// @vitest-environment happy-dom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TimelineEventData, TimelineItemData } from "@/core/types";
import { item, textEvent } from "../../messages/message-panel-test-utils";
import type { TimelinePanelHandle } from "../../messages/timeline-panel";
import type { FullyReadMarkerTracker } from "./use-timeline-read-receipts";
import { useRoomReadControls, type UseRoomReadControlsArgs } from "./use-room-read-controls";

const mocks = vi.hoisted(() => ({
  markRoomAsRead: vi.fn(async () => {}),
  sendFullyReadMarker: vi.fn(async () => {}),
  sendTimelineReadReceipt: vi.fn(async () => {}),
  setRoomMarkedUnread: vi.fn(async () => {}),
}));

vi.mock("@/core/bridge/rooms", () => ({
  markRoomAsRead: mocks.markRoomAsRead,
  onRoomMarkedAsRead: () => () => {},
  sendFullyReadMarker: mocks.sendFullyReadMarker,
  sendTimelineReadReceipt: mocks.sendTimelineReadReceipt,
  setRoomMarkedUnread: mocks.setRoomMarkedUnread,
}));

function createTracker(): FullyReadMarkerTracker {
  const sent = new Set<string>();
  return {
    isAlreadySent: vi.fn((id: string) => sent.has(id)),
    wasLocallySent: vi.fn((id: string) => sent.has(id)),
    markSent: vi.fn((id: string) => { sent.add(id); }),
    clearFailed: vi.fn((id: string) => { sent.delete(id); }),
    clearPending: vi.fn(),
  };
}

describe("useRoomReadControls", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    mocks.markRoomAsRead.mockReset().mockResolvedValue(undefined);
    mocks.sendFullyReadMarker.mockReset().mockResolvedValue(undefined);
    mocks.sendTimelineReadReceipt.mockReset().mockResolvedValue(undefined);
    mocks.setRoomMarkedUnread.mockReset().mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  function mountControls(overrides: Partial<UseRoomReadControlsArgs> = {}) {
    const mainContainerRef = createRef<HTMLDivElement>();
    const timelinePanelRef = createRef<TimelinePanelHandle>();
    const tracker = createTracker();
    const flushPendingReadMarker = vi.fn();
    const markReadProgress = vi.fn();
    const dismissReadMarker = vi.fn();
    const onJumpToEvent = vi.fn();

    let latest!: ReturnType<typeof useRoomReadControls>;

    const baseArgs: UseRoomReadControlsArgs = {
      clientId: "client-1",
      roomId: "!room:example.org",
      generation: 7,
      ownUserId: "@me:example.org",
      isJoinedRoom: true,
      items: [],
      events: [],
      ready: true,
      isViewingHistory: false,
      readMarker: null,
      fullyReadEventId: null,
      hasRoomUnreadActivity: false,
      isRoomMarkedUnread: false,
      unreadThreadCount: 0,
      readPreferencesReady: true,
      publicReadReceipt: true,
      readReceiptsLoading: false,
      readReceiptsLoadFailed: false,
      escapeBlocked: false,
      mainContainerRef,
      timelinePanelRef,
      fullyReadTracker: tracker,
      flushPendingReadMarker,
      markReadProgress,
      dismissReadMarker,
      onJumpToEvent,
      ...overrides,
    };

    function Harness() {
      latest = useRoomReadControls(baseArgs);
      return <div ref={mainContainerRef} />;
    }

    act(() => {
      root.render(<Harness />);
    });

    return {
      get controls() { return latest; },
      tracker,
      flushPendingReadMarker,
      markReadProgress,
      dismissReadMarker,
    };
  }

  it("short-circuits Escape without preventDefault or network writes on an already-read room", async () => {
    const peer = textEvent({ id: "$peer", senderId: "@alice:example.org" });
    const { dismissReadMarker } = mountControls({
      events: [peer],
      items: [item(peer)],
      hasRoomUnreadActivity: false,
      readMarker: null,
      fullyReadEventId: "$peer",
    });

    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => {
      window.dispatchEvent(event);
      await Promise.resolve();
    });

    expect(event.defaultPrevented).toBe(false);
    expect(mocks.markRoomAsRead).not.toHaveBeenCalled();
    expect(mocks.sendFullyReadMarker).not.toHaveBeenCalled();
    expect(mocks.sendTimelineReadReceipt).not.toHaveBeenCalled();
    expect(mocks.setRoomMarkedUnread).not.toHaveBeenCalled();
    expect(dismissReadMarker).not.toHaveBeenCalled();
  });

  it("preserves unread threads on Escape by advancing only the main timeline (bypassing mark_read, honoring private receipts) and clearing m.marked_unread", async () => {
    const peer = textEvent({ id: "$peer", senderId: "@alice:example.org" });
    const own = textEvent({ id: "$own", senderId: "@me:example.org" });
    const readMarker = {
      item: { type: "ReadMarker" as const, timeline_item_id: "sdk-marker" },
      previousEventId: "$old",
      nextEventId: "$peer",
    };

    const { dismissReadMarker, tracker } = mountControls({
      events: [peer, own],
      items: [readMarker.item, item(peer), item(own)],
      hasRoomUnreadActivity: true,
      isRoomMarkedUnread: true,
      unreadThreadCount: 2,
      readMarker,
      readPreferencesReady: false, // mark_read disabled -> manual Escape still runs
      publicReadReceipt: false, // read_receipts disabled -> strictly m.read.private
    });

    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => {
      window.dispatchEvent(event);
      await Promise.resolve();
    });

    expect(event.defaultPrevented).toBe(true);
    expect(mocks.markRoomAsRead).not.toHaveBeenCalled();
    expect(mocks.sendFullyReadMarker).toHaveBeenCalledWith("client-1", "!room:example.org", "$own");
    expect(tracker.markSent).toHaveBeenCalledWith("$own");
    expect(mocks.sendTimelineReadReceipt).toHaveBeenCalledWith(
      { clientId: "client-1", roomId: "!room:example.org", scope: { kind: "room" } },
      7,
      "$peer",
      "m.read.private",
    );
    expect(mocks.setRoomMarkedUnread).toHaveBeenCalledWith("client-1", "!room:example.org", false);
    expect(dismissReadMarker).toHaveBeenCalledTimes(1);
  });

  it("excludes own, redacted, and Encrypted events from handleMessageSent readReceiptEventId fallback", () => {
    const peer: TimelineEventData = textEvent({ id: "$peer", senderId: "@alice:example.org" });
    const redacted: TimelineEventData = {
      ...textEvent({ id: "$redacted", senderId: "@bob:example.org" }),
      is_redacted: true,
      content: { type: "Redacted" },
    };
    const encrypted: TimelineEventData = {
      ...textEvent({ id: "$utd", senderId: "@bob:example.org" }),
      content: { type: "Encrypted", reason: "UTD", cause: "missing_room_key" },
    };
    const own: TimelineEventData = textEvent({ id: "$own", senderId: "@me:example.org" });
    const items: TimelineItemData[] = [item(peer), item(redacted), item(encrypted), item(own)];

    const { controls, flushPendingReadMarker, markReadProgress, dismissReadMarker } = mountControls({
      events: [peer, redacted, encrypted, own],
      items,
      ownUserId: "@me:example.org",
    });

    act(() => {
      controls.handleMessageSent();
    });

    // m.fully_read advances to latest non-UTD remote main event ($own),
    // while readReceiptEventId falls back to latest remote non-own, non-redacted, non-UTD event ($peer).
    expect(flushPendingReadMarker).toHaveBeenCalledWith("$own");
    expect(markReadProgress).toHaveBeenCalledWith({
      fullyReadEventId: null,
      readReceiptEventId: "$peer",
    });
    expect(dismissReadMarker).toHaveBeenCalledTimes(1);
  });

  it("falls back to main-timeline-only read clear on Escape and banner clear while room threads have not resolved (source === undefined)", async () => {
    const peer = textEvent({ id: "$peer", senderId: "@alice:example.org" });
    const own = textEvent({ id: "$own", senderId: "@me:example.org" });
    const readMarker = {
      item: { type: "ReadMarker" as const, timeline_item_id: "sdk-marker" },
      previousEventId: "$old",
      nextEventId: "$peer",
    };

    const { controls, dismissReadMarker } = mountControls({
      events: [peer, own],
      items: [readMarker.item, item(peer), item(own)],
      hasRoomUnreadActivity: true,
      isRoomMarkedUnread: true,
      unreadThreadCount: 0,
      threadsResolved: false,
      readMarker,
      publicReadReceipt: false,
    });

    // Escape while threads are still unresolved must NEVER invoke room-wide markRoomAsRead.
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => {
      window.dispatchEvent(event);
      await Promise.resolve();
    });

    expect(event.defaultPrevented).toBe(true);
    expect(mocks.markRoomAsRead).not.toHaveBeenCalled();
    expect(mocks.sendFullyReadMarker).toHaveBeenCalledWith("client-1", "!room:example.org", "$own");
    expect(mocks.sendTimelineReadReceipt).toHaveBeenCalledWith(
      { clientId: "client-1", roomId: "!room:example.org", scope: { kind: "room" } },
      7,
      "$peer",
      "m.read.private",
    );
    expect(mocks.setRoomMarkedUnread).toHaveBeenCalledWith("client-1", "!room:example.org", false);
    expect(dismissReadMarker).toHaveBeenCalledTimes(1);

    // Unread banner manual clear also stays on main-timeline-only while threads are unresolved.
    mocks.sendFullyReadMarker.mockClear();
    mocks.sendTimelineReadReceipt.mockClear();
    await act(async () => {
      controls.unreadMarkerNotice?.onMarkAsRead();
      await Promise.resolve();
    });
    expect(mocks.markRoomAsRead).not.toHaveBeenCalled();
    expect(mocks.sendFullyReadMarker).toHaveBeenCalledWith("client-1", "!room:example.org", "$own");
  });
});
