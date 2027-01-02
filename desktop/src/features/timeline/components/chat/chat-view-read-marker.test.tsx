// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoreCommandError } from "@/core/bridge/common";
import { handleTimelineEvent } from "@/core/events/handlers/timeline";
import { useNavigationStore } from "@/features/navigation";
import { resetRoomPermissionsCache } from "@/features/permissions";
import { resetRoomPowerLevelTagsCache } from "@/features/room-members";
import { preferenceKeys } from "@/hooks/use-preference";
import { resetEmoticonPacksCache } from "@/shared/emoticon-packs-store";
import { launchRoom } from "@/test/launch-fixtures";
import { useClientStore } from "@/stores/client-store";
import { useNotificationStore } from "@/stores/notification-store";
import { useRoomStore } from "@/stores/room-store";
import type { TimelineEventData, TimelineItemData } from "@/core/types";
import { item, textEvent } from "../messages/message-panel-test-utils";
import { useTimelineStore } from "../../state/timeline-store";
import { ChatView } from "./chat-view";

const mocks = vi.hoisted(() => ({
  openRoomTimeline: vi.fn(),
  openRoomTimelineAroundEvent: vi.fn(),
  closeRoomTimeline: vi.fn(async () => {}),
  sendFullyReadMarker: vi.fn(async () => {}),
  sendTimelineReadReceipt: vi.fn(async () => {}),
  markRoomAsRead: vi.fn(async () => {}),
  setRoomMarkedUnread: vi.fn(async () => {}),
  markRead: true,
  markReadLoadFailed: false,
  readReceipts: true,
  readReceiptsLoadFailed: false,
  showReadReceipts: true,
  showReadReceiptsLoading: false,
  showReadReceiptsLoadFailed: false,
  developerMode: true,
  isDesktop: true,
  isWindowFocused: true,
  listRoomThreads: vi.fn(async () => ({ source: "server" as const, rows: [], next: null })),
}));

vi.mock("@/core/bridge/rooms", async (original) => ({
  ...await original<typeof import("@/core/bridge/rooms")>(),
  openRoomTimeline: mocks.openRoomTimeline,
  openRoomTimelineAroundEvent: mocks.openRoomTimelineAroundEvent,
  unsubscribe: vi.fn(async () => {}),
  closeRoomTimeline: mocks.closeRoomTimeline,
  getRoomEmoticonState: vi.fn(async () => ({ packs: [] })),
  getRoomMembers: vi.fn(async () => []),
  getSearchIndexStatus: vi.fn(async () => null),
  sendTypingNotice: vi.fn(async () => {}),
  getRoomPermissions: vi.fn(async () => ({ can_send_message: true })),
  sendFullyReadMarker: mocks.sendFullyReadMarker,
  sendTimelineReadReceipt: mocks.sendTimelineReadReceipt,
  markRoomAsRead: mocks.markRoomAsRead,
  setRoomMarkedUnread: mocks.setRoomMarkedUnread,
  listRoomThreads: mocks.listRoomThreads,
  paginateBackward: vi.fn(async (clientId, roomId, options) => ({
    view: { clientId, roomId, scope: { kind: "room" } },
    generation: 1,
    direction: "Backward",
    requestId: options.requestId,
    requestedLimit: 20,
    hitBoundary: true,
    itemCountBefore: 0,
    itemCountAfter: 0,
    firstItemIdBefore: null,
    firstItemIdAfter: null,
    lastItemIdBefore: null,
    lastItemIdAfter: null,
  })),
}));

vi.mock("@/hooks/use-preference", async (original) => ({
  ...await original<typeof import("@/hooks/use-preference")>(),
  usePreference: (key: string, fallback: unknown) => {
    if (key === preferenceKeys.developerMode) {
      return { value: mocks.developerMode, isLoading: false };
    }
    if (key.endsWith(".privacy.mark_read")) {
      return { value: mocks.markRead, isLoading: false, loadFailed: mocks.markReadLoadFailed };
    }
    if (key.endsWith(".privacy.read_receipts")) {
      return { value: mocks.readReceipts, isLoading: false, loadFailed: mocks.readReceiptsLoadFailed };
    }
    if (key.endsWith(".privacy.show_read_receipts")) {
      return {
        value: mocks.showReadReceipts,
        isLoading: mocks.showReadReceiptsLoading,
        loadFailed: mocks.showReadReceiptsLoadFailed,
      };
    }
    return { value: fallback, isLoading: false, loadFailed: false };
  },
}));

vi.mock("@/hooks/use-window-active", () => ({ useWindowActive: () => mocks.isWindowFocused }));
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => mocks.isDesktop }));
vi.mock("@/core/platform/local-drafts", () => ({
  localDraftApi: () => ({
    read: async () => ({ epoch: "fixture", draft: null }),
    write: async () => {},
  }),
}));

function stateAclEvent(id: string): TimelineEventData {
  return {
    ...textEvent({ id, senderId: "@admin:example.org" }),
    content: {
      type: "State",
      state_type: "m.room.server_acl",
      description: "Updated server ACLs",
    },
  };
}

function encryptedEvent(id: string, senderId = "@alice:example.org"): TimelineEventData {
  return {
    ...textEvent({ id, senderId }),
    content: {
      type: "Encrypted",
      reason: "Unable to decrypt",
      cause: "missing_room_key",
    },
  };
}

async function settleFakeTimerPresentation(container: HTMLElement) {
  for (let step = 0; step < 12; step += 1) {
    if (container.querySelector('[data-timeline-presentation-settled="true"]')) return;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16);
    });
  }
}

describe("ChatView read marker leave sync", () => {
  beforeEach(() => {
    mocks.openRoomTimeline.mockReset();
    mocks.openRoomTimelineAroundEvent.mockReset();
    mocks.closeRoomTimeline.mockReset().mockResolvedValue(undefined);
    mocks.sendFullyReadMarker.mockReset().mockResolvedValue(undefined);
    mocks.sendTimelineReadReceipt.mockReset().mockResolvedValue(undefined);
    mocks.markRoomAsRead.mockReset().mockResolvedValue(undefined);
    mocks.setRoomMarkedUnread.mockReset().mockResolvedValue(undefined);
    mocks.markRead = true;
    mocks.markReadLoadFailed = false;
    mocks.readReceipts = true;
    mocks.readReceiptsLoadFailed = false;
    mocks.showReadReceipts = true;
    mocks.showReadReceiptsLoading = false;
    mocks.showReadReceiptsLoadFailed = false;
    mocks.developerMode = true;
    mocks.isDesktop = true;
    mocks.isWindowFocused = true;
    mocks.listRoomThreads.mockReset().mockResolvedValue({ source: "server", rows: [], next: null });
    resetRoomPermissionsCache();
    resetRoomPowerLevelTagsCache();
    resetEmoticonPacksCache();
    useNotificationStore.setState({ roomUnread: {} });
    useNavigationStore.setState({ entries: [], cursor: -1, revision: 0, pending: null });
  });

  afterEach(() => {
    useTimelineStore.getState().clearAll();
    resetRoomPermissionsCache();
    resetRoomPowerLevelTagsCache();
    resetEmoticonPacksCache();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("flushes m.fully_read to trailing server_acl events when switching rooms in ChatView without passive writes", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("mx_ScrollPanel")) {
        return new DOMRect(0, 0, 500, 300);
      }
      const order: Record<string, number> = { $text: 20, $acl1: 80, $acl2: 140 };
      const id = this.dataset.timelineRemoteEventId;
      return new DOMRect(0, id && id in order ? order[id]! : 0, 500, 36);
    });

    const roomA = launchRoom({ room_id: "!bigtech:example.org" });
    const roomB = launchRoom({ room_id: "!other:example.org" });
    const lastText = textEvent({ id: "$text", senderId: "@alice:example.org" });
    const acl1 = stateAclEvent("$acl1");
    const acl2 = stateAclEvent("$acl2");
    const roomAItems: TimelineItemData[] = [
      item(lastText),
      { type: "ReadMarker", timeline_item_id: "sdk-marker" },
      item(acl1),
      item(acl2),
    ];

    mocks.openRoomTimeline.mockImplementation(async (clientId: string, roomId: string) => ({
      view: { clientId, roomId, scope: { kind: "room" } },
      generation: 1,
      initialItems: roomId === roomA.room_id ? roomAItems : [],
      initialEvents: roomId === roomA.room_id ? [lastText, acl1, acl2] : [],
      subscriptionId: `sub:${roomId}`,
    }));

    useClientStore.setState({ activeClientId: roomA.client_id, clientIds: [roomA.client_id] });
    useRoomStore.setState({ rooms: [roomA, roomB], activeRoomId: roomA.room_id, hasInitialized: true });

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<ChatView key={roomA.room_id} roomId={roomA.room_id} onOpenRoomSettings={() => {}} />);
      });
      await vi.waitFor(() => {
        expect(container.querySelector('[data-timeline-presentation-settled="true"]')).toBeTruthy();
      });
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });

      expect(container.querySelector('[data-timeline-read-marker="true"]')).toBeTruthy();
      expect(mocks.sendFullyReadMarker).not.toHaveBeenCalled();
      expect(mocks.sendTimelineReadReceipt).not.toHaveBeenCalled();

      // Switch to roomB (unmounting roomA's ChatView).
      await act(async () => {
        root.render(<ChatView key={roomB.room_id} roomId={roomB.room_id} onOpenRoomSettings={() => {}} />);
      });

      expect(mocks.sendFullyReadMarker).toHaveBeenCalledTimes(1);
      expect(mocks.sendFullyReadMarker).toHaveBeenCalledWith(roomA.client_id, roomA.room_id, "$acl2");
      expect(mocks.sendTimelineReadReceipt).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("re-measures and flushes m.fully_read on leave after closing the compact Threads directory panel", async () => {
    mocks.isDesktop = false;
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("mx_ScrollPanel")) {
        return new DOMRect(0, 0, 500, 300);
      }
      const order: Record<string, number> = { $old: 20, $unread: 80 };
      const id = this.dataset.timelineRemoteEventId;
      return new DOMRect(0, id && id in order ? order[id]! : 0, 500, 36);
    });

    const roomA = launchRoom({ room_id: "!compact-dir:example.org" });
    const oldMsg = textEvent({ id: "$old", senderId: "@alice:example.org" });
    const unreadMsg = textEvent({ id: "$unread", senderId: "@alice:example.org" });
    const roomAItems: TimelineItemData[] = [
      item(oldMsg),
      { type: "ReadMarker", timeline_item_id: "sdk-marker" },
      item(unreadMsg),
    ];

    mocks.openRoomTimeline.mockResolvedValue({
      view: { clientId: roomA.client_id, roomId: roomA.room_id, scope: { kind: "room" } },
      generation: 1,
      initialItems: roomAItems,
      initialEvents: [oldMsg, unreadMsg],
      subscriptionId: "sub:compact",
    });

    useClientStore.setState({ activeClientId: roomA.client_id, clientIds: [roomA.client_id] });
    useRoomStore.setState({ rooms: [roomA], activeRoomId: roomA.room_id, hasInitialized: true });
    useNavigationStore.setState({
      entries: [{
        clientId: roomA.client_id,
        destination: { kind: "room", roomId: roomA.room_id, context: { spaceId: null, otherRooms: false } },
        directory: "threads",
      }],
      cursor: 0,
      revision: 1,
      pending: null,
    });

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<ChatView key={roomA.room_id} roomId={roomA.room_id} onOpenRoomSettings={() => {}} />);
      });
      await vi.waitFor(() => {
        expect(container.querySelector('[data-timeline-presentation-settled="true"]')).toBeTruthy();
      });
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      expect(container.querySelector("[data-room-main]")?.hasAttribute("inert")).toBe(true);

      // Close Threads directory so main timeline becomes non-inert and visible.
      await act(async () => {
        useNavigationStore.getState().updateVisit(roomA.client_id, roomA.room_id, { directory: undefined });
      });
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      expect(container.querySelector("[data-room-main]")?.hasAttribute("inert")).toBe(false);
      expect(mocks.sendFullyReadMarker).not.toHaveBeenCalled();

      // Leaving room now flushes $unread.
      await act(async () => {
        root.render(null);
      });
      expect(mocks.sendFullyReadMarker).toHaveBeenCalledTimes(1);
      expect(mocks.sendFullyReadMarker).toHaveBeenCalledWith(roomA.client_id, roomA.room_id, "$unread");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("does not steal return focus back to Composer when closing the Threads side panel", async () => {
    mocks.isDesktop = true;
    vi.spyOn(document, "hasFocus").mockReturnValue(true);

    const roomA = launchRoom({ room_id: "!return-focus:example.org" });
    const msg = textEvent({ id: "$msg", senderId: "@alice:example.org" });
    mocks.openRoomTimeline.mockResolvedValue({
      view: { clientId: roomA.client_id, roomId: roomA.room_id, scope: { kind: "room" } },
      generation: 1,
      initialItems: [item(msg)],
      initialEvents: [msg],
      subscriptionId: "sub:focus",
    });

    useClientStore.setState({ activeClientId: roomA.client_id, clientIds: [roomA.client_id] });
    useRoomStore.setState({ rooms: [roomA], activeRoomId: roomA.room_id, hasInitialized: true });
    useNavigationStore.setState({
      entries: [{
        clientId: roomA.client_id,
        destination: { kind: "room", roomId: roomA.room_id, context: { spaceId: null, otherRooms: false } },
        directory: "threads",
      }],
      cursor: 0,
      revision: 1,
      pending: null,
    });

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<ChatView key={roomA.room_id} roomId={roomA.room_id} onOpenRoomSettings={() => {}} />);
      });
      await vi.waitFor(() => {
        expect(container.querySelector('button[aria-label="Close threads"]')).toBeTruthy();
      });

      const closeThreads = container.querySelector<HTMLButtonElement>('button[aria-label="Close threads"]')!;
      await act(async () => {
        closeThreads.click();
      });
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });

      const threadsTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="Threads"]');
      expect(threadsTrigger).not.toBeNull();
      expect(document.activeElement).toBe(threadsTrigger);
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("auto-reads the live tail after 350ms dwell while keeping NEW divider pinned across sync echoes until room switch", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("mx_ScrollPanel")) {
        return new DOMRect(0, 0, 500, 300);
      }
      const order: Record<string, number> = { $old: 20, $unread: 80 };
      const id = this.dataset.timelineRemoteEventId;
      return new DOMRect(0, id && id in order ? order[id]! : 0, 500, 36);
    });

    const roomA = launchRoom({ room_id: "!auto-dwell:example.org" });
    const roomB = launchRoom({ room_id: "!auto-dwell-b:example.org" });
    const oldMsg = textEvent({ id: "$old", senderId: "@alice:example.org" });
    const unreadMsg = textEvent({ id: "$unread", senderId: "@alice:example.org" });
    const roomAItems: TimelineItemData[] = [
      item(oldMsg),
      { type: "ReadMarker", timeline_item_id: "sdk-marker" },
      item(unreadMsg),
    ];

    mocks.openRoomTimeline.mockImplementation(async (clientId: string, roomId: string) => ({
      view: { clientId, roomId, scope: { kind: "room" } },
      generation: 1,
      initialItems: roomId === roomA.room_id ? roomAItems : [],
      initialEvents: roomId === roomA.room_id ? [oldMsg, unreadMsg] : [],
      subscriptionId: `sub:${roomId}`,
    }));

    useClientStore.setState({ activeClientId: roomA.client_id, clientIds: [roomA.client_id] });
    useRoomStore.setState({ rooms: [roomA, roomB], activeRoomId: roomA.room_id, hasInitialized: true });

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<ChatView key={roomA.room_id} roomId={roomA.room_id} onOpenRoomSettings={() => {}} />);
      });
      await settleFakeTimerPresentation(container);
      expect(container.querySelector('[data-timeline-presentation-settled="true"]')).toBeTruthy();
      expect(container.querySelector('[data-timeline-read-marker="true"]')).toBeTruthy();
      expect(mocks.sendTimelineReadReceipt).not.toHaveBeenCalled();
      expect(mocks.sendFullyReadMarker).not.toHaveBeenCalled();

      // Still 0 writes at 349ms; fires at 350ms while m.fully_read stays deferred and NEW stays visible.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(349);
      });
      expect(mocks.sendTimelineReadReceipt).not.toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(mocks.sendTimelineReadReceipt).toHaveBeenCalledTimes(1);
      expect(mocks.sendTimelineReadReceipt).toHaveBeenCalledWith(
        { clientId: roomA.client_id, roomId: roomA.room_id, scope: { kind: "room" } },
        1,
        "$unread",
        "m.read",
      );
      expect(mocks.sendFullyReadMarker).not.toHaveBeenCalled();
      expect(container.querySelector('[data-timeline-read-marker="true"]')).toBeTruthy();

      // Sync echo removes SDK ReadMarker -> visual NEW divider MUST remain visible.
      await act(async () => {
        useTimelineStore.getState().applyDiffs(
          roomA.client_id,
          roomA.room_id,
          [{ op: "Remove", index: 1 }],
          1,
        );
      });
      expect(container.querySelector('[data-timeline-read-marker="true"]')).toBeTruthy();

      // Switching rooms flushes m.fully_read cleanly.
      await act(async () => {
        root.render(<ChatView key={roomB.room_id} roomId={roomB.room_id} onOpenRoomSettings={() => {}} />);
      });
      expect(mocks.sendFullyReadMarker).toHaveBeenCalledTimes(1);
      expect(mocks.sendFullyReadMarker).toHaveBeenCalledWith(roomA.client_id, roomA.room_id, "$unread");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("blocks auto-read while unfocused, behind MessageSearchSheet, or behind Settings overlay, and wakes on close/focus", async () => {
    vi.useFakeTimers();
    let hasFocus = false;
    mocks.isWindowFocused = false;
    vi.spyOn(document, "hasFocus").mockImplementation(() => hasFocus);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("mx_ScrollPanel")) {
        return new DOMRect(0, 0, 500, 300);
      }
      const order: Record<string, number> = { $old: 20, $unread: 80 };
      const id = this.dataset.timelineRemoteEventId;
      return new DOMRect(0, id && id in order ? order[id]! : 0, 500, 36);
    });

    const roomA = launchRoom({ room_id: "!overlays:example.org" });
    const oldMsg = textEvent({ id: "$old", senderId: "@alice:example.org" });
    const unreadMsg = textEvent({ id: "$unread", senderId: "@alice:example.org" });
    mocks.openRoomTimeline.mockResolvedValue({
      view: { clientId: roomA.client_id, roomId: roomA.room_id, scope: { kind: "room" } },
      generation: 1,
      initialItems: [item(oldMsg), { type: "ReadMarker", timeline_item_id: "sdk-marker" }, item(unreadMsg)],
      initialEvents: [oldMsg, unreadMsg],
      subscriptionId: "sub:overlays",
    });

    useClientStore.setState({ activeClientId: roomA.client_id, clientIds: [roomA.client_id] });
    useRoomStore.setState({ rooms: [roomA], activeRoomId: roomA.room_id, hasInitialized: true });

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      // 1. Unfocused window -> 0 writes even after 500ms.
      await act(async () => {
        root.render(<ChatView key={roomA.room_id} roomId={roomA.room_id} onOpenRoomSettings={() => {}} />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(mocks.sendTimelineReadReceipt).not.toHaveBeenCalled();

      // 2. Hide workspace behind inert/aria-hidden Settings overlay BEFORE regaining focus -> still 0 writes after focus + 500ms.
      await act(async () => {
        container.setAttribute("inert", "");
        container.setAttribute("aria-hidden", "true");
        hasFocus = true;
        mocks.isWindowFocused = true;
        root.render(<ChatView key={roomA.room_id} roomId={roomA.room_id} onOpenRoomSettings={() => {}} />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(mocks.sendTimelineReadReceipt).not.toHaveBeenCalled();

      // 3. Open MessageSearchSheet and remove Settings overlay inert/aria-hidden -> MessageSearchSheet still blocks auto-read.
      const searchInput = container.querySelector<HTMLInputElement>('[data-command-target="message-search"]')!;
      await act(async () => {
        container.removeAttribute("inert");
        container.removeAttribute("aria-hidden");
        const nativeValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        nativeValueSetter.call(searchInput, "hello");
        searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(mocks.sendTimelineReadReceipt).not.toHaveBeenCalled();

      // 4. Close MessageSearchSheet -> auto-read fires after 350ms while NEW divider stays visible.
      const clearSearch = container.querySelector<HTMLButtonElement>('button[aria-label="Close search"]')!;
      await act(async () => {
        clearSearch.click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(350);
      });
      expect(mocks.sendTimelineReadReceipt).toHaveBeenCalledTimes(1);
      expect(mocks.sendTimelineReadReceipt).toHaveBeenCalledWith(
        { clientId: roomA.client_id, roomId: roomA.room_id, scope: { kind: "room" } },
        1,
        "$unread",
        "m.read",
      );
      expect(container.querySelector('[data-timeline-read-marker="true"]')).toBeTruthy();
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("auto-reads live incoming messages and decrypted UTD messages while honoring privacy toggles without spawning a NEW divider", async () => {
    vi.useFakeTimers();
    mocks.readReceipts = false;
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("mx_ScrollPanel")) {
        return new DOMRect(0, 0, 500, 300);
      }
      const order: Record<string, number> = { $base: 20, $live: 80, $utd: 140 };
      const id = this.dataset.timelineRemoteEventId;
      return new DOMRect(0, id && id in order ? order[id]! : 0, 500, 36);
    });

    const roomA = launchRoom({ room_id: "!live-utd:example.org" });
    const baseMsg = textEvent({ id: "$base", senderId: "@alice:example.org" });
    mocks.openRoomTimeline.mockResolvedValue({
      view: { clientId: roomA.client_id, roomId: roomA.room_id, scope: { kind: "room" } },
      generation: 1,
      initialItems: [item(baseMsg)],
      initialEvents: [baseMsg],
      subscriptionId: "sub:live-utd",
    });

    useClientStore.setState({ activeClientId: roomA.client_id, clientIds: [roomA.client_id] });
    useRoomStore.setState({ rooms: [roomA], activeRoomId: roomA.room_id, hasInitialized: true });

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<ChatView key={roomA.room_id} roomId={roomA.room_id} onOpenRoomSettings={() => {}} />);
      });
      await settleFakeTimerPresentation(container);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(350);
      });
      // Initial $base read with m.read.private (because readReceipts=false)
      expect(mocks.sendTimelineReadReceipt).toHaveBeenCalledTimes(1);
      expect(mocks.sendTimelineReadReceipt).toHaveBeenLastCalledWith(
        { clientId: roomA.client_id, roomId: roomA.room_id, scope: { kind: "room" } },
        1,
        "$base",
        "m.read.private",
      );

      // Live incoming message while focused at bottom (with readMarker === null)
      const liveMsg = textEvent({ id: "$live", senderId: "@bob:example.org" });
      await act(async () => {
        useTimelineStore.getState().applyDiffs(
          roomA.client_id,
          roomA.room_id,
          [{ op: "PushBack", value: item(liveMsg) }],
          1,
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(350);
      });
      expect(mocks.sendTimelineReadReceipt).toHaveBeenCalledTimes(2);
      expect(mocks.sendTimelineReadReceipt).toHaveBeenLastCalledWith(
        { clientId: roomA.client_id, roomId: roomA.room_id, scope: { kind: "room" } },
        1,
        "$live",
        "m.read.private",
      );
      expect(container.querySelector('[data-timeline-read-marker="true"]')).toBeNull();

      // UTD event arrives -> skipped even after 500ms
      const utdMsg = encryptedEvent("$utd", "@carol:example.org");
      await act(async () => {
        useTimelineStore.getState().applyDiffs(
          roomA.client_id,
          roomA.room_id,
          [{ op: "PushBack", value: item(utdMsg) }],
          1,
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(mocks.sendTimelineReadReceipt).toHaveBeenCalledTimes(2);

      // UTD event decrypts in-place -> automatically sends m.read.private after 350ms
      const decryptedMsg = textEvent({ id: "$utd", senderId: "@carol:example.org" });
      await act(async () => {
        useTimelineStore.getState().applyDiffs(
          roomA.client_id,
          roomA.room_id,
          [{ op: "Set", index: 2, value: item(decryptedMsg) }],
          1,
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(350);
      });
      expect(mocks.sendTimelineReadReceipt).toHaveBeenCalledTimes(3);
      expect(mocks.sendTimelineReadReceipt).toHaveBeenLastCalledWith(
        { clientId: roomA.client_id, roomId: roomA.room_id, scope: { kind: "room" } },
        1,
        "$utd",
        "m.read.private",
      );

      // Turning markRead off suppresses subsequent live arrivals completely.
      mocks.markRead = false;
      const silencedMsg = textEvent({ id: "$silenced", senderId: "@bob:example.org" });
      await act(async () => {
        useTimelineStore.getState().applyDiffs(
          roomA.client_id,
          roomA.room_id,
          [{ op: "PushBack", value: item(silencedMsg) }],
          1,
        );
        root.render(<ChatView key={roomA.room_id} roomId={roomA.room_id} onOpenRoomSettings={() => {}} />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(mocks.sendTimelineReadReceipt).toHaveBeenCalledTimes(3);
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("shows UnreadMarkerNotice when NEW divider is strictly above viewport and hides when divider enters viewport or is marked read", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    let markerTop = -60;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("mx_ScrollPanel")) {
        return new DOMRect(0, 0, 500, 300);
      }
      if (this.dataset.timelineReadMarker === "true") {
        return new DOMRect(0, markerTop, 500, 32);
      }
      const order: Record<string, number> = { $old: -120, $unread: 80 };
      const id = this.dataset.timelineRemoteEventId;
      return new DOMRect(0, id && id in order ? order[id]! : 0, 500, 36);
    });

    const room = launchRoom({ room_id: "!above-marker:example.org", unread_count: 1 });
    const oldMsg = textEvent({ id: "$old", senderId: "@alice:example.org" });
    const unreadMsg = textEvent({ id: "$unread", senderId: "@alice:example.org" });
    mocks.openRoomTimeline.mockResolvedValue({
      view: { clientId: room.client_id, roomId: room.room_id, scope: { kind: "room" } },
      generation: 1,
      fullyReadEventId: "$old",
      isMarkedUnread: false,
      initialItems: [
        item(oldMsg),
        { type: "ReadMarker", timeline_item_id: "sdk-marker" },
        item(unreadMsg),
      ],
      initialEvents: [oldMsg, unreadMsg],
      subscriptionId: "sub:above",
    });

    useClientStore.setState({ activeClientId: room.client_id, clientIds: [room.client_id] });
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id, hasInitialized: true });

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<ChatView key={room.room_id} roomId={room.room_id} onOpenRoomSettings={() => {}} />);
      });
      await vi.waitFor(() => {
        expect(container.querySelector("[data-unread-marker-notice]")).toBeTruthy();
      });

      const scrollIntoView = vi.fn();
      const divider = container.querySelector<HTMLElement>('[data-timeline-read-marker="true"]')!;
      divider.scrollIntoView = scrollIntoView;
      await act(async () => {
        container.querySelector<HTMLButtonElement>("[data-unread-marker-jump]")!.click();
      });
      expect(scrollIntoView).toHaveBeenCalledTimes(1);

      // Once NEW divider enters the viewport, the notice disappears immediately.
      markerTop = 20;
      const scrollNode = container.querySelector<HTMLElement>(".mx_ScrollPanel")!;
      await act(async () => {
        scrollNode.dispatchEvent(new Event("scroll"));
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      expect(container.querySelector("[data-unread-marker-notice]")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("shows off-window UnreadMarkerNotice, handles Jump to unread M_NOT_FOUND gracefully, and Mark as read bypasses markRead while honoring readReceipts", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    mocks.markRead = false;
    mocks.readReceipts = false;

    const room = launchRoom({ room_id: "!off-window-banner:example.org", unread_count: 15 });
    const tailMsg = textEvent({ id: "$tail", senderId: "@alice:example.org" });
    mocks.openRoomTimeline.mockResolvedValue({
      view: { clientId: room.client_id, roomId: room.room_id, scope: { kind: "room" } },
      generation: 1,
      fullyReadEventId: "$ancient-unread",
      isMarkedUnread: false,
      initialItems: [item(tailMsg)],
      initialEvents: [tailMsg],
      subscriptionId: "sub:off-window",
    });
    mocks.openRoomTimelineAroundEvent.mockRejectedValueOnce(
      new CoreCommandError({
        code: null,
        kind: "MatrixApi",
        message: "Event not found",
        httpStatusCode: 404,
        matrixErrorCode: "M_NOT_FOUND",
      }),
    );

    useClientStore.setState({ activeClientId: room.client_id, clientIds: [room.client_id] });
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id, hasInitialized: true });

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<ChatView key={room.room_id} roomId={room.room_id} onOpenRoomSettings={() => {}} />);
      });
      await vi.waitFor(() => {
        expect(container.querySelector("[data-unread-marker-notice]")).toBeTruthy();
      });

      // Clicking Jump to unread invokes openRoomTimelineAroundEvent and handles M_NOT_FOUND without crashing.
      await act(async () => {
        container.querySelector<HTMLButtonElement>("[data-unread-marker-jump]")!.click();
      });
      await vi.waitFor(() => {
        expect(mocks.openRoomTimelineAroundEvent).toHaveBeenCalledWith(
          room.client_id,
          room.room_id,
          "$ancient-unread",
        );
        expect(container.textContent).toContain("That message is unavailable");
      });

      // Clicking Mark as read bypasses markRead=false, honors readReceipts=false (m.read.private), and dismisses the pill.
      await act(async () => {
        container.querySelector<HTMLButtonElement>("[data-unread-marker-mark-read]")!.click();
        await Promise.resolve();
      });
      expect(mocks.markRoomAsRead).toHaveBeenCalledWith(room.client_id, room.room_id, "m.read.private");
      expect(container.querySelector("[data-unread-marker-notice]")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("handles Escape at strictly lowest priority (yields to dialogs/pickers/side-panels/defaultPrevented) and marks room read otherwise", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    mocks.markRead = false;
    mocks.readReceipts = false;

    const room = launchRoom({ room_id: "!escape-room:example.org", unread_count: 2 });
    const oldMsg = textEvent({ id: "$old", senderId: "@alice:example.org" });
    const unreadMsg = textEvent({ id: "$unread", senderId: "@alice:example.org" });
    mocks.openRoomTimeline.mockResolvedValue({
      view: { clientId: room.client_id, roomId: room.room_id, scope: { kind: "room" } },
      generation: 1,
      fullyReadEventId: "$old",
      isMarkedUnread: true,
      initialItems: [
        item(oldMsg),
        { type: "ReadMarker", timeline_item_id: "sdk-marker" },
        item(unreadMsg),
      ],
      initialEvents: [oldMsg, unreadMsg],
      subscriptionId: "sub:escape",
    });

    useClientStore.setState({ activeClientId: room.client_id, clientIds: [room.client_id] });
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id, hasInitialized: true });

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<ChatView key={room.room_id} roomId={room.room_id} onOpenRoomSettings={() => {}} />);
      });
      await vi.waitFor(() => {
        expect(container.querySelector('[data-timeline-read-marker="true"]')).toBeTruthy();
      });

      // 1. Blocked when a modal dialog is open.
      const dialog = document.createElement("div");
      dialog.setAttribute("role", "dialog");
      document.body.append(dialog);
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
      expect(mocks.markRoomAsRead).not.toHaveBeenCalled();
      dialog.remove();

      // 2. Blocked when an emoji picker is open.
      const picker = document.createElement("div");
      picker.setAttribute("data-emoji-picker-root", "");
      document.body.append(picker);
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
      expect(mocks.markRoomAsRead).not.toHaveBeenCalled();
      picker.remove();

      // 3. Blocked when another handler already called preventDefault().
      const prevented = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      prevented.preventDefault();
      await act(async () => {
        window.dispatchEvent(prevented);
      });
      expect(mocks.markRoomAsRead).not.toHaveBeenCalled();

      // 4. With no overlays/panels/active reply/edit, Escape marks room read (m.read.private) and dismisses NEW.
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await Promise.resolve();
      });
      expect(mocks.markRoomAsRead).toHaveBeenCalledTimes(1);
      expect(mocks.markRoomAsRead).toHaveBeenCalledWith(room.client_id, room.room_id, "m.read.private");
      expect(container.querySelector('[data-timeline-read-marker="true"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("reconciles external multi-device RoomReadMarkerUpdated events in ChatView via timeline store", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const room = launchRoom({ room_id: "!sync-marker:example.org" });
    const msg1 = textEvent({ id: "$m1", senderId: "@alice:example.org" });
    const msg2 = textEvent({ id: "$m2", senderId: "@alice:example.org" });
    mocks.openRoomTimeline.mockResolvedValue({
      view: { clientId: room.client_id, roomId: room.room_id, scope: { kind: "room" } },
      generation: 1,
      fullyReadEventId: "$m1",
      isMarkedUnread: false,
      initialItems: [
        item(msg1),
        { type: "ReadMarker", timeline_item_id: "sdk-marker" },
        item(msg2),
      ],
      initialEvents: [msg1, msg2],
      subscriptionId: "sub:sync-marker",
    });

    useClientStore.setState({ activeClientId: room.client_id, clientIds: [room.client_id] });
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id, hasInitialized: true });

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<ChatView key={room.room_id} roomId={room.room_id} onOpenRoomSettings={() => {}} />);
      });
      await vi.waitFor(() => {
        expect(container.querySelector('[data-timeline-read-marker="true"]')).toBeTruthy();
      });

      // Another device marks $m2 as fully read -> NEW divider clears immediately.
      await act(async () => {
        const handled = handleTimelineEvent(
          {
            domain: "RoomReadMarkerUpdated",
            payload: { client_id: room.client_id, room_id: room.room_id, event_id: "$m2" },
          },
          {
            applyDiffs: useTimelineStore.getState().applyDiffs,
            applyRoomReadMarkerUpdated: useTimelineStore.getState().applyRoomReadMarkerUpdated,
            setPresence: vi.fn(),
          },
        );
        expect(handled).toBe(true);
      });
      expect(container.querySelector('[data-timeline-read-marker="true"]')).toBeNull();

      // Another device moves m.fully_read backwards to $m1 -> NEW divider re-appears before $m2.
      await act(async () => {
        useTimelineStore.getState().applyRoomReadMarkerUpdated(room.client_id, room.room_id, "$m1");
      });
      expect(container.querySelector('[data-timeline-read-marker="true"]')).toBeTruthy();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("fails closed to m.read.private when account.privacy.read_receipts fails to load, never leaking public m.read", async () => {
    vi.useFakeTimers();
    mocks.readReceipts = true; // fallback value on load failure
    mocks.readReceiptsLoadFailed = true;
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("mx_ScrollPanel")) {
        return new DOMRect(0, 0, 500, 300);
      }
      const order: Record<string, number> = { $m1: 20, $m2: 80 };
      const id = this.dataset.timelineRemoteEventId;
      return new DOMRect(0, id && id in order ? order[id]! : 0, 500, 36);
    });

    const room = launchRoom({ room_id: "!fail-closed-rr:example.org" });
    const m1 = textEvent({ id: "$m1", senderId: "@alice:example.org" });
    const m2 = textEvent({ id: "$m2", senderId: "@bob:example.org" });
    mocks.openRoomTimeline.mockResolvedValue({
      view: { clientId: room.client_id, roomId: room.room_id, scope: { kind: "room" } },
      generation: 1,
      initialItems: [item(m1), item(m2)],
      initialEvents: [m1, m2],
      subscriptionId: "sub:fail-closed-rr",
    });

    useClientStore.setState({ activeClientId: room.client_id, clientIds: [room.client_id] });
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id, hasInitialized: true });

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<ChatView key={room.room_id} roomId={room.room_id} onOpenRoomSettings={() => {}} />);
      });
      await settleFakeTimerPresentation(container);

      // Auto-read must fail closed to m.read.private.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(350);
      });
      expect(mocks.sendTimelineReadReceipt).toHaveBeenCalledTimes(1);
      expect(mocks.sendTimelineReadReceipt).toHaveBeenLastCalledWith(
        { clientId: room.client_id, roomId: room.room_id, scope: { kind: "room" } },
        1,
        "$m2",
        "m.read.private",
      );

      // Explicit click interaction on $m1 must also fail closed to m.read.private.
      const row1 = container.querySelector<HTMLElement>('[data-timeline-remote-event-id="$m1"]')!;
      await act(async () => {
        row1.dispatchEvent(new PointerEvent("pointerup", { button: 0, bubbles: true }));
      });
      expect(mocks.sendTimelineReadReceipt).toHaveBeenCalledTimes(2);
      expect(mocks.sendTimelineReadReceipt).toHaveBeenLastCalledWith(
        { clientId: room.client_id, roomId: room.room_id, scope: { kind: "room" } },
        1,
        "$m1",
        "m.read.private",
      );
      expect(
        mocks.sendTimelineReadReceipt.mock.calls.some((call) => (call as unknown[])[3] === "m.read"),
      ).toBe(false);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("suppresses all automatic read receipts and leave-sync m.fully_read when account.privacy.mark_read fails to load", async () => {
    vi.useFakeTimers();
    mocks.markRead = true; // fallback value on load failure
    mocks.markReadLoadFailed = true;
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("mx_ScrollPanel")) {
        return new DOMRect(0, 0, 500, 300);
      }
      const order: Record<string, number> = { $old: 20, $unread: 80 };
      const id = this.dataset.timelineRemoteEventId;
      return new DOMRect(0, id && id in order ? order[id]! : 0, 500, 36);
    });

    const roomA = launchRoom({ room_id: "!fail-closed-mr:example.org" });
    const roomB = launchRoom({ room_id: "!fail-closed-mr-b:example.org" });
    const oldMsg = textEvent({ id: "$old", senderId: "@alice:example.org" });
    const unreadMsg = textEvent({ id: "$unread", senderId: "@alice:example.org" });
    mocks.openRoomTimeline.mockImplementation(async (clientId: string, roomId: string) => ({
      view: { clientId, roomId, scope: { kind: "room" } },
      generation: 1,
      initialItems: roomId === roomA.room_id
        ? [item(oldMsg), { type: "ReadMarker", timeline_item_id: "sdk-marker" }, item(unreadMsg)]
        : [],
      initialEvents: roomId === roomA.room_id ? [oldMsg, unreadMsg] : [],
      subscriptionId: `sub:${roomId}`,
    }));

    useClientStore.setState({ activeClientId: roomA.client_id, clientIds: [roomA.client_id] });
    useRoomStore.setState({ rooms: [roomA, roomB], activeRoomId: roomA.room_id, hasInitialized: true });

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<ChatView key={roomA.room_id} roomId={roomA.room_id} onOpenRoomSettings={() => {}} />);
      });
      await settleFakeTimerPresentation(container);

      // Dwelling past 350ms emits zero automatic read receipts.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(mocks.sendTimelineReadReceipt).not.toHaveBeenCalled();

      // Leaving roomA emits zero automatic m.fully_read writes.
      await act(async () => {
        root.render(<ChatView key={roomB.room_id} roomId={roomB.room_id} onOpenRoomSettings={() => {}} />);
      });
      expect(mocks.sendTimelineReadReceipt).not.toHaveBeenCalled();
      expect(mocks.sendFullyReadMarker).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("hides incoming read receipt avatars fail-closed while show_read_receipts is loading or fails to load without affecting outbound receipts", async () => {
    vi.useFakeTimers();
    mocks.showReadReceipts = true;
    mocks.showReadReceiptsLoading = true;
    mocks.showReadReceiptsLoadFailed = false;
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("mx_ScrollPanel")) {
        return new DOMRect(0, 0, 500, 300);
      }
      return new DOMRect(0, 40, 500, 36);
    });

    const room = launchRoom({ room_id: "!show-receipts-fail-closed:example.org" });
    const msg = textEvent({ id: "$msg", senderId: "@alice:example.org" });
    mocks.openRoomTimeline.mockResolvedValue({
      view: { clientId: room.client_id, roomId: room.room_id, scope: { kind: "room" } },
      generation: 1,
      initialItems: [item(msg)],
      initialEvents: [msg],
      readReceipts: {
        $msg: {
          readers: [{ userId: "@bob:example.org", displayName: "Bob", timestampMs: 1_700_000_000_000 }],
          totalCount: 1,
        },
      },
      subscriptionId: `sub:${room.room_id}`,
    });

    useClientStore.setState({ activeClientId: room.client_id, clientIds: [room.client_id] });
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id, hasInitialized: true });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<ChatView key={room.room_id} roomId={room.room_id} onOpenRoomSettings={() => {}} />);
      });
      await settleFakeTimerPresentation(container);

      // While show_read_receipts is loading, incoming receipt avatars are hidden.
      expect(container.querySelector("[data-read-receipt-trigger]")).toBeNull();

      // Outbound auto-read receipts still work normally.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(mocks.sendTimelineReadReceipt).toHaveBeenCalledWith(
        { clientId: room.client_id, roomId: room.room_id, scope: { kind: "room" } },
        1,
        "$msg",
        "m.read",
      );

      // Load failure also stays fail-closed even though fallback value is true.
      mocks.showReadReceiptsLoading = false;
      mocks.showReadReceiptsLoadFailed = true;
      await act(async () => {
        root.render(<ChatView key={room.room_id} roomId={room.room_id} onOpenRoomSettings={() => {}} />);
      });
      expect(container.querySelector("[data-read-receipt-trigger]")).toBeNull();

      // Once loaded cleanly with value=true, incoming receipt avatars appear.
      mocks.showReadReceiptsLoadFailed = false;
      await act(async () => {
        root.render(<ChatView key={room.room_id} roomId={room.room_id} onOpenRoomSettings={() => {}} />);
      });
      expect(
        container.querySelector("[data-read-receipt-trigger]")?.getAttribute("aria-label"),
      ).toBe("Read by Bob");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
