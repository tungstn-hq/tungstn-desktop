// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoreCommandError } from "@/core/bridge/common";
import type { TimelineEventData, TimelineSubscription } from "@/core/types";
import { openFocusedEvent, useEventNavigation, useNavigationStore } from "@/features/navigation";
import { resetRoomPermissionsCache } from "@/features/permissions";
import { ROOM_SWITCH_MARK_PREFIX, resetRoomSwitchPerformanceForTests } from "@/core/performance/room-switch-performance";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { launchRoom } from "@/test/launch-fixtures";
import { textEvent } from "../messages/message-panel-test-utils";
import { closeThread, useThreadReader } from "../../state/thread-reader";
import { readPosition, savePosition } from "../../state/reading-position";
import { liveTimelineMode, roomTimelineFromItems } from "../../state/timeline-room-state";
import { timelineRoomKey, useTimelineStore } from "../../state/timeline-store";
import { ChatView } from "./chat-view";

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  openAround: vi.fn(),
  openThread: vi.fn(),
  closeThread: vi.fn(async () => {}),
  resolveThreadRoot: vi.fn(),
  resolveEventNavigation: vi.fn(),
  getRoomPermissions: vi.fn(),
  paginateBackward: vi.fn(),
  paginateForward: vi.fn(),
  sendFullyReadMarker: vi.fn(async () => {}),
  sendTimelineReadReceipt: vi.fn(async () => {}),
}));

vi.mock("@/core/bridge/rooms", async (original) => ({
  ...await original<typeof import("@/core/bridge/rooms")>(),
  openRoomTimeline: mocks.open,
  openRoomTimelineAroundEvent: mocks.openAround,
  openThreadTimeline: mocks.openThread,
  closeThreadTimeline: mocks.closeThread,
  resolveThreadRoot: mocks.resolveThreadRoot,
  resolveEventNavigation: mocks.resolveEventNavigation,
  unsubscribe: vi.fn(async () => {}),
  closeRoomTimeline: vi.fn(async () => {}),
  getRoomEmoticonState: vi.fn(async () => ({ packs: [] })),
  getRoomMembers: vi.fn(async () => []),
  getSearchIndexStatus: vi.fn(async () => null),
  sendTypingNotice: vi.fn(async () => {}),
  listRoomPins: vi.fn(async () => []),
  getRoomPinPreview: vi.fn(async () => textEvent({ id: "$pin" })),
  getRoomPermissions: mocks.getRoomPermissions,
  sendFullyReadMarker: mocks.sendFullyReadMarker,
  sendTimelineReadReceipt: mocks.sendTimelineReadReceipt,
  paginateBackward: mocks.paginateBackward,
  paginateForward: mocks.paginateForward,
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

function roomSnapshot(clientId: string, roomId: string, events: TimelineEventData[], generation = 1): TimelineSubscription {
  return {
    view: { clientId, roomId, scope: { kind: "room" } },
    generation,
    initialEvents: events,
    initialItems: events.map((event) => ({ type: "Event", event })),
    subscriptionId: `${roomId}:${generation}`,
  };
}

describe("ChatView loading presentation and deadlock regressions", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    resetRoomPermissionsCache();
    resetRoomSwitchPerformanceForTests();
    mocks.getRoomPermissions.mockResolvedValue({ can_send_message: true });
    mocks.paginateBackward.mockImplementation(async (clientId: string, roomId: string, options?: { requestId?: string }) => ({
      view: { clientId, roomId, scope: { kind: "room" } },
      generation: 1,
      direction: "Backward",
      requestId: options?.requestId ?? "back",
      requestedLimit: 20,
      hitBoundary: true,
      itemCountBefore: 0,
      itemCountAfter: 0,
      firstItemIdBefore: null,
      lastItemIdBefore: null,
      firstItemIdAfter: null,
      lastItemIdAfter: null,
    }));
    mocks.paginateForward.mockImplementation(async (clientId: string, roomId: string, options?: { requestId?: string }) => ({
      view: { clientId, roomId, scope: { kind: "room" } },
      generation: 1,
      direction: "Forward",
      requestId: options?.requestId ?? "fwd",
      requestedLimit: 20,
      hitBoundary: true,
      itemCountBefore: 0,
      itemCountAfter: 0,
      firstItemIdBefore: null,
      lastItemIdBefore: null,
      firstItemIdAfter: null,
      lastItemIdAfter: null,
    }));
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    const activeThread = useThreadReader.getState().reader;
    if (activeThread) closeThread(activeThread.target);
    useTimelineStore.getState().clearAll();
    useEventNavigation.setState({ request: null, returning: null });
    localStorage.clear();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("hides the loading spinner below warning banners on openError and focus.unavailable", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const room = launchRoom({ room_id: "!err:example.org" });
    useClientStore.setState({ activeClientId: room.client_id, clientIds: [room.client_id] });
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id, hasInitialized: true });
    useSpaceStore.setState({ spaces: [], hasInitialized: true, activeSpaceId: null });

    let resolveRetry!: (value: TimelineSubscription) => void;
    mocks.open
      .mockRejectedValueOnce(new Error("offline"))
      .mockReturnValueOnce(new Promise((resolve) => { resolveRetry = resolve; }));

    await act(async () => root.render(<ChatView roomId={room.room_id} onOpenRoomSettings={() => {}} />));
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });

    expect(container.textContent).toContain("Your reading position could not be loaded");
    expect(container.querySelector("[data-timeline-loading-overlay]")?.className).toContain("opacity-0");

    // Clicking Retry clears openError so the spinner becomes eligible again after 500ms.
    const retryButton = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Retry")!;
    await act(async () => retryButton.click());
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(container.querySelector("[data-timeline-loading-overlay]")?.className).toContain("opacity-100");

    // Resolving the open and triggering a 404 M_NOT_FOUND focus request suppresses the spinner again.
    mocks.openAround.mockRejectedValueOnce(new CoreCommandError({
      kind: "MatrixApi",
      code: null,
      matrixErrorCode: "M_NOT_FOUND",
      httpStatusCode: 404,
      message: "Missing event",
    }));
    useTimelineStore.getState().requestEventFocus(room.client_id, room.room_id, "$missing", 12);
    await act(async () => {
      resolveRetry(roomSnapshot(room.client_id, room.room_id, [textEvent({ id: "$live" })]));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });

    expect(container.textContent).toContain("That message is unavailable");
    expect(container.querySelector("[data-timeline-loading-overlay]")?.className).toContain("opacity-0");
  });

  it("settles cleanly when a saved restoreLatest position points to a threaded reply omitted by projectThreadRoots", async () => {
    const room = launchRoom({ room_id: "!threaded:example.org" });
    const rootEvent = textEvent({ id: "$root" });
    const replyEvent: TimelineEventData = {
      ...textEvent({ id: "$reply" }),
      thread_root_event_id: "$root",
    };
    const newerEvent = textEvent({ id: "$newer" });

    mocks.open.mockResolvedValueOnce(roomSnapshot(room.client_id, room.room_id, [rootEvent, replyEvent, newerEvent]));
    useClientStore.setState({ activeClientId: room.client_id, clientIds: [room.client_id] });
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id, hasInitialized: true });
    useSpaceStore.setState({ spaces: [], hasInitialized: true, activeSpaceId: null });
    useTimelineStore.getState().requestEventFocus(room.client_id, room.room_id, "$reply", 12, true);

    await act(async () => root.render(<ChatView roomId={room.room_id} onOpenRoomSettings={() => {}} />));

    await vi.waitFor(() => {
      expect(useTimelineStore.getState().focusRequests[timelineRoomKey(room.client_id, room.room_id)]).toBeUndefined();
      expect(container.querySelector('[data-room-main] [data-timeline-presentation-settled="true"]')).toBeTruthy();
    });
    const contentLayer = container.querySelector<HTMLElement>("[data-room-main] [data-timeline-content-layer]");
    expect(contentLayer?.className).toContain("opacity-100");
    expect(contentLayer?.hasAttribute("inert")).toBe(false);
    expect(container.querySelector('[data-room-main] [data-timeline-remote-event-id="$root"]')).toBeTruthy();
    expect(container.querySelector('[data-room-main] [data-timeline-remote-event-id="$reply"]')).toBeNull();
  });

  it("reveals the main room timeline instead of stalling blank when entering a room directly into a thread", async () => {
    const room = launchRoom({ room_id: "!direct-thread:example.org" });
    const rootEvent = textEvent({ id: "$root" });
    const replyEvent: TimelineEventData = {
      ...textEvent({ id: "$reply" }),
      thread_root_event_id: "$root",
    };

    mocks.open.mockResolvedValueOnce(roomSnapshot(room.client_id, room.room_id, [rootEvent, replyEvent], 7));
    mocks.resolveEventNavigation.mockResolvedValueOnce({
      view: { clientId: room.client_id, roomId: room.room_id, scope: { kind: "thread", root_event_id: "$root" } },
      eventId: "$reply",
      displayEventId: "$reply",
      via: [],
    });
    mocks.openAround.mockResolvedValueOnce({
      view: { clientId: room.client_id, roomId: room.room_id, scope: { kind: "thread", root_event_id: "$root" } },
      generation: 9,
      initialItems: [{ type: "Event", event: rootEvent }, { type: "Event", event: replyEvent }],
      initialEvents: [],
      subscriptionId: "thread-focused",
    });

    useClientStore.setState({ activeClientId: room.client_id, clientIds: [room.client_id] });
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id, hasInitialized: true });
    useSpaceStore.setState({ spaces: [], hasInitialized: true, activeSpaceId: null });
    useNavigationStore.setState({
      clientId: room.client_id,
      destination: { kind: "inbox" },
      entries: [{ clientId: room.client_id, destination: { kind: "inbox" } }],
      cursor: 0,
      pending: null,
      revision: 1,
    });

    await act(async () => openFocusedEvent(room.client_id, room.room_id, "$reply"));
    const revision = useNavigationStore.getState().revision;
    await act(async () => {
      useNavigationStore.getState().settle(revision, useNavigationStore.getState().pending!.destination);
      root.render(<ChatView roomId={room.room_id} onOpenRoomSettings={() => {}} />);
    });

    await vi.waitFor(() => {
      expect(container.querySelector('aside[data-thread-root-id="$root"]')).toBeTruthy();
      expect(container.querySelector('[data-room-main] [data-timeline-presentation-settled="true"]')).toBeTruthy();
    });
    const mainContent = container.querySelector<HTMLElement>("[data-room-main] [data-timeline-content-layer]");
    expect(mainContent?.className).toContain("opacity-100");
    expect(mainContent?.hasAttribute("inert")).toBe(false);
    expect(container.querySelector("[data-room-main] [data-timeline-loading-overlay]")?.className).toContain("opacity-0");
  });

  it("settles the initial loading overlay instead of spinning forever when backward pagination fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const room = launchRoom({ room_id: "!voice-chat:example.org" });
    mocks.open.mockResolvedValueOnce(roomSnapshot(room.client_id, room.room_id, [], 1));
    mocks.paginateBackward.mockRejectedValue(new Error("Failed to load more messages"));

    useClientStore.setState({ activeClientId: room.client_id, clientIds: [room.client_id] });
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id, hasInitialized: true });
    useSpaceStore.setState({ spaces: [], hasInitialized: true, activeSpaceId: null });

    try {
      await act(async () => root.render(<ChatView roomId={room.room_id} onOpenRoomSettings={() => {}} />));

      await vi.waitFor(() => {
        expect(mocks.paginateBackward).toHaveBeenCalledTimes(1);
        expect(container.querySelector('[data-room-main] [data-timeline-presentation-settled="true"]')).toBeTruthy();
      });
      const mainContent = container.querySelector<HTMLElement>("[data-room-main] [data-timeline-content-layer]");
      expect(mainContent?.className).toContain("opacity-100");
      expect(container.querySelector("[data-room-main] [data-timeline-loading-overlay]")?.className).toContain("opacity-0");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("gates composer-ready on joined room permissions and marks at most once per presentation generation", async () => {
    const room = launchRoom({ room_id: "!composer-gate:example.org" });
    mocks.open.mockResolvedValue(roomSnapshot(room.client_id, room.room_id, [textEvent({ id: "$m1" })], 1));

    let resolvePermissions!: (value: { can_send_message: boolean }) => void;
    mocks.getRoomPermissions.mockImplementationOnce(
      () => new Promise((resolve) => { resolvePermissions = resolve; }),
    );

    useClientStore.setState({ activeClientId: room.client_id, clientIds: [room.client_id] });
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id, hasInitialized: true });
    useSpaceStore.setState({ spaces: [], hasInitialized: true, activeSpaceId: null });

    const markSpy = vi.spyOn(performance, "mark");
    const composerReadyCalls = () => markSpy.mock.calls.filter(
      ([name]) => name === `${ROOM_SWITCH_MARK_PREFIX}composer-ready`,
    );
    const chromeCommittedCalls = () => markSpy.mock.calls.filter(
      ([name]) => name === `${ROOM_SWITCH_MARK_PREFIX}room-chrome-committed`,
    );

    await act(async () => root.render(
      <ChatView roomId={room.room_id} onOpenRoomSettings={() => {}} presentationGeneration={3} />,
    ));

    expect(chromeCommittedCalls()).toHaveLength(1);
    expect(chromeCommittedCalls()[0]?.[1]).toEqual({
      detail: { generation: 3, roomId: room.room_id },
    });
    expect(composerReadyCalls()).toHaveLength(0);

    await act(async () => {
      resolvePermissions({ can_send_message: true });
    });

    await vi.waitFor(() => {
      expect(composerReadyCalls()).toHaveLength(1);
    });
    expect(composerReadyCalls()[0]?.[1]).toEqual({
      detail: { generation: 3, roomId: room.room_id },
    });

    // Subsequent re-renders for the same (presentationGeneration, roomId) must not re-fire.
    await act(async () => root.render(
      <ChatView roomId={room.room_id} onOpenRoomSettings={() => {}} presentationGeneration={3} />,
    ));
    expect(composerReadyCalls()).toHaveLength(1);

    // A new presentation generation with restricted (read-only) permissions marks once after resolving.
    resetRoomPermissionsCache();
    let resolveRestrictedPermissions!: (value: { can_send_message: boolean }) => void;
    mocks.getRoomPermissions.mockImplementationOnce(
      () => new Promise((resolve) => { resolveRestrictedPermissions = resolve; }),
    );
    await act(async () => root.render(
      <ChatView roomId={room.room_id} onOpenRoomSettings={() => {}} presentationGeneration={4} />,
    ));
    expect(composerReadyCalls()).toHaveLength(1);

    await act(async () => {
      resolveRestrictedPermissions({ can_send_message: false });
    });
    await vi.waitFor(() => {
      expect(composerReadyCalls()).toHaveLength(2);
    });
    expect(composerReadyCalls()[1]?.[1]).toEqual({
      detail: { generation: 4, roomId: room.room_id },
    });
  });

  it("does not mark composer-ready when the room is missing or Invited", async () => {
    const invitedRoom = launchRoom({ room_id: "!invited:example.org", membership: "Invited" });
    useClientStore.setState({ activeClientId: invitedRoom.client_id, clientIds: [invitedRoom.client_id] });
    useRoomStore.setState({ rooms: [], activeRoomId: "!missing:example.org", hasInitialized: true });
    useSpaceStore.setState({ spaces: [], hasInitialized: true, activeSpaceId: null });

    const markSpy = vi.spyOn(performance, "mark");
    const composerReadyCalls = () => markSpy.mock.calls.filter(
      ([name]) => name === `${ROOM_SWITCH_MARK_PREFIX}composer-ready`,
    );

    await act(async () => root.render(
      <ChatView roomId="!missing:example.org" onOpenRoomSettings={() => {}} presentationGeneration={1} />,
    ));
    expect(composerReadyCalls()).toHaveLength(0);

    useRoomStore.setState({ rooms: [invitedRoom], activeRoomId: invitedRoom.room_id, hasInitialized: true });
    await act(async () => root.render(
      <ChatView roomId={invitedRoom.room_id} onOpenRoomSettings={() => {}} presentationGeneration={2} />,
    ));
    expect(composerReadyCalls()).toHaveLength(0);
  });

  it("reveals warm-refreshing live cache hits at opacity-100 on frame 0 while blocking read markers, receipts, and durable capture until ready", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const room = launchRoom({ room_id: "!warm-live:example.org" });
    const key = timelineRoomKey(room.client_id, room.room_id);
    const older = textEvent({ id: "$older", senderId: "@alice:example.org" });
    const latest = textEvent({ id: "$latest", senderId: "@alice:example.org" });
    const cachedTimeline = roomTimelineFromItems({
      items: [
        { type: "Event", event: older },
        { type: "ReadMarker", timeline_item_id: "cached-marker" },
        { type: "Event", event: latest },
      ],
      hitStart: true,
      hitEnd: true,
      mode: liveTimelineMode(),
    });
    savePosition(room.client_id, room.room_id, {
      version: 1,
      eventId: "$preserved-saved",
      viewportOffset: 12,
      mode: "history",
      latestTimestamp: 1,
    });
    useTimelineStore.setState({
      timelines: { [key]: cachedTimeline },
      roomOrder: [key],
    });
    // Saved restoreLatest focus pointing at the cached tail must NOT hide warm-refreshing live reveal.
    useTimelineStore.getState().requestEventFocus(room.client_id, room.room_id, "$latest", 12, true);

    let resolveWarmOpen!: (value: TimelineSubscription) => void;
    mocks.open.mockReturnValueOnce(new Promise((resolve) => {
      resolveWarmOpen = resolve;
    }));
    useClientStore.setState({ activeClientId: room.client_id, clientIds: [room.client_id] });
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id, hasInitialized: true });
    useSpaceStore.setState({ spaces: [], hasInitialized: true, activeSpaceId: null });

    await act(async () => root.render(
      <ChatView roomId={room.room_id} onOpenRoomSettings={() => {}} presentationGeneration={5} />,
    ));

    expect(useTimelineStore.getState().timelines[key]?.lifecycle).toBe("warm-refreshing");
    const contentLayer = container.querySelector<HTMLElement>("[data-room-main] [data-timeline-content-layer]");
    expect(contentLayer?.className).toContain("opacity-100");
    expect(contentLayer?.hasAttribute("inert")).toBe(false);
    expect(container.querySelector('[data-room-main] [data-timeline-presentation-settled="true"]')).toBeTruthy();

    // Even while visible during warm-refreshing, read markers, read receipts, and durable position capture stay strictly blocked.
    expect(container.querySelector('[data-timeline-read-marker="true"]')).toBeNull();
    const scrollNode = container.querySelector<HTMLElement>(".mx_ScrollPanel")!;
    await act(async () => {
      scrollNode.dispatchEvent(new Event("scroll", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(mocks.sendTimelineReadReceipt).not.toHaveBeenCalled();
    expect(mocks.sendFullyReadMarker).not.toHaveBeenCalled();
    expect(readPosition(room.client_id, room.room_id)?.eventId).toBe("$preserved-saved");

    // Resolving the refresh transitions to ready and lets focus restoration finish cleanly.
    await act(async () => {
      resolveWarmOpen(roomSnapshot(room.client_id, room.room_id, [older, latest], 1));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(32);
    });
    expect(useTimelineStore.getState().timelines[key]?.lifecycle).toBe("ready");
    expect(useTimelineStore.getState().focusRequests[key]).toBeUndefined();
  });

  it.each([
    { label: "history", restoreLatest: false, exact: undefined, targetId: "$older" },
    { label: "exact", restoreLatest: undefined, exact: true, targetId: "$latest" },
  ])("keeps warm-refreshing cache hits concealed at opacity-0 when restoring a $label focus request", async ({
    restoreLatest,
    exact,
    targetId,
  }) => {
    vi.useFakeTimers();
    const room = launchRoom({ room_id: `!warm-${restoreLatest === false ? "history" : "exact"}:example.org` });
    const key = timelineRoomKey(room.client_id, room.room_id);
    const older = textEvent({ id: "$older" });
    const latest = textEvent({ id: "$latest" });
    useTimelineStore.setState({
      timelines: {
        [key]: roomTimelineFromItems({
          items: [{ type: "Event", event: older }, { type: "Event", event: latest }],
          hitStart: true,
          hitEnd: true,
          mode: liveTimelineMode(),
        }),
      },
      roomOrder: [key],
    });
    useTimelineStore.getState().requestEventFocus(
      room.client_id,
      room.room_id,
      targetId,
      exact ? undefined : 12,
      restoreLatest,
      exact,
    );

    let resolveWarmOpen!: (value: TimelineSubscription) => void;
    mocks.open.mockReturnValueOnce(new Promise((resolve) => {
      resolveWarmOpen = resolve;
    }));
    useClientStore.setState({ activeClientId: room.client_id, clientIds: [room.client_id] });
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id, hasInitialized: true });
    useSpaceStore.setState({ spaces: [], hasInitialized: true, activeSpaceId: null });

    await act(async () => root.render(
      <ChatView roomId={room.room_id} onOpenRoomSettings={() => {}} presentationGeneration={6} />,
    ));

    expect(useTimelineStore.getState().timelines[key]?.lifecycle).toBe("warm-refreshing");
    const contentLayer = () => container.querySelector<HTMLElement>("[data-room-main] [data-timeline-content-layer]");
    expect(contentLayer()?.className).toContain("opacity-0");
    expect(contentLayer()?.hasAttribute("inert")).toBe(true);

    // Only after the fresh snapshot resolves and focus places the target should the panel reveal.
    await act(async () => {
      resolveWarmOpen(roomSnapshot(room.client_id, room.room_id, [older, latest], 1));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(64);
    });

    expect(useTimelineStore.getState().focusRequests[key]).toBeUndefined();
    expect(contentLayer()?.className).toContain("opacity-100");
    expect(contentLayer()?.hasAttribute("inert")).toBe(false);
  });
});
