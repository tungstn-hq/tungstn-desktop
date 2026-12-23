// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useNavigationStore } from "@/features/navigation";
import { preferenceKeys } from "@/hooks/use-preference";
import { launchRoom } from "@/test/launch-fixtures";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import type { TimelineEventData, TimelineItemData } from "@/core/types";
import { item, textEvent } from "../messages/message-panel-test-utils";
import { useTimelineStore } from "../../state/timeline-store";
import { ChatView } from "./chat-view";

const mocks = vi.hoisted(() => ({
  openRoomTimeline: vi.fn(),
  closeRoomTimeline: vi.fn(async () => {}),
  sendFullyReadMarker: vi.fn(async () => {}),
  sendTimelineReadReceipt: vi.fn(async () => {}),
  markRead: true,
  developerMode: true,
  isDesktop: true,
  listThreads: vi.fn(async () => ({ items: [], nextBatch: null })),
}));

vi.mock("@/core/bridge/rooms", async (original) => ({
  ...await original<typeof import("@/core/bridge/rooms")>(),
  openRoomTimeline: mocks.openRoomTimeline,
  unsubscribe: vi.fn(async () => {}),
  closeRoomTimeline: mocks.closeRoomTimeline,
  getRoomEmoticonState: vi.fn(async () => ({ packs: [] })),
  getRoomMembers: vi.fn(async () => []),
  getSearchIndexStatus: vi.fn(async () => null),
  sendTypingNotice: vi.fn(async () => {}),
  getRoomPermissions: vi.fn(async () => ({ can_send_message: true })),
  sendFullyReadMarker: mocks.sendFullyReadMarker,
  sendTimelineReadReceipt: mocks.sendTimelineReadReceipt,
  listThreads: mocks.listThreads,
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
      return { value: mocks.markRead, isLoading: false };
    }
    return { value: fallback, isLoading: false };
  },
}));

vi.mock("@/hooks/use-window-active", () => ({ useWindowActive: () => true }));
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

describe("ChatView read marker leave sync", () => {
  beforeEach(() => {
    mocks.openRoomTimeline.mockReset();
    mocks.closeRoomTimeline.mockReset().mockResolvedValue(undefined);
    mocks.sendFullyReadMarker.mockReset().mockResolvedValue(undefined);
    mocks.sendTimelineReadReceipt.mockReset().mockResolvedValue(undefined);
    mocks.markRead = true;
    mocks.developerMode = true;
    mocks.isDesktop = true;
    mocks.listThreads.mockReset().mockResolvedValue({ items: [], nextBatch: null });
    useNavigationStore.setState({ entries: [], cursor: -1, revision: 0, pending: null });
  });

  afterEach(() => {
    useTimelineStore.getState().clearAll();
    vi.restoreAllMocks();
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
});
