// @vitest-environment happy-dom
// Real-store restoration regressions, including layout-started pagination.
import { CoreCommandError } from "@/core/bridge/common";
import { act, useLayoutEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bridgeMocks, deferred, setupTimelineStoreTest, textEvent } from "@/features/timeline/state/timeline-store-test-harness";
import { timelineRoomKey, useTimelineStore } from "@/features/timeline/state/timeline-store";
import { buildTimelineRoomViewState, useTimelineRoomActions, useTimelineRoomViewState } from "@/features/timeline/state/timeline-store-access";
import { useTimelineLifecycle } from "@/features/timeline/components/chat/hooks/use-timeline-lifecycle";
import { useTimelineFocusRequest } from "@/features/timeline/components/chat/hooks/use-timeline-focus-request";
import { useDurableReadingPosition } from "@/features/timeline/components/messages/use-durable-reading-position";
import { buildMessagePanelRows } from "@/features/timeline/components/messages/message-panel-rows";
import { readPosition } from "@/features/timeline/state/reading-position";
import type { ScrollPanel } from "@/features/timeline/components/messages/scroll-panel";
import type { TimelineEventData } from "@/core/types";

const clientId = "client-1";
const roomId = "!room:example.com";
const key = timelineRoomKey(clientId, roomId);
const saved = textEvent("$saved", "Synced");
const newer = textEvent("$newer", "Synced");
let container: HTMLDivElement;
let root: Root;
let focusControls: ReturnType<typeof useTimelineFocusRequest>;

beforeEach(() => {
  setupTimelineStoreTest();
  vi.useFakeTimers();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => window.setTimeout(() => callback(0), 16));
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((frame) => window.clearTimeout(frame));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useTimelineStore.getState().clearAll();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function Host({ startPaginationIn, hideState = false }: { startPaginationIn?: "live" | "event"; hideState?: boolean }) {
  const view = useTimelineRoomViewState(clientId, roomId);
  const actions = useTimelineRoomActions();
  const startedPagination = useRef(false);
  const panel = useRef({ scrollToBottom: vi.fn(), scrollToEvent: vi.fn((eventId: string) => {
    const timeline = useTimelineStore.getState().timelines[key]!;
    return buildMessagePanelRows({ items: timeline.window.activeItems, eventById: new Map(), hitStart: false, showStateEvents: !hideState })
      .some((row) => row.kind === "event" && row.event.remote_event_id === eventId);
  }) });
  const ready = useTimelineLifecycle({ clientId, roomId, openTimeline: actions.openTimeline, closeTimeline: actions.closeTimeline });
  // ScrollPanel's fill starts during layout, before the focus hook's passive effect.
  useLayoutEffect(() => {
    if (!startedPagination.current && view.mode.kind === startPaginationIn && !view.isRefreshing) {
      startedPagination.current = true;
      void (startPaginationIn === "live" ? actions.paginateBackward : actions.paginateForward)(clientId, roomId);
    }
  }, [actions, startPaginationIn, view.isRefreshing, view.mode.kind]);
  const focus = useTimelineFocusRequest({ clientId, roomId, events: view.events, revealRevision: view.revealRevision, revealReady: view.revealReady, showStateEvents: !hideState, isRefreshing: view.isRefreshing || !ready,
    clearEventFocusRequest: actions.clearEventFocusRequest, openTimelineAroundEvent: actions.openTimelineAroundEvent,
    pendingFocusRequest: view.focusRequest, revealLoadedEvent: actions.revealLoadedEvent, timelinePanelRef: panel });
  focusControls = focus;
  return <span>{focus.failed ? "retryable" : focus.unavailable ? "unavailable" : "available"}</span>;
}

it("hands a caught-up history window to a genuine live subscription", async () => {
  bridgeMocks.openRoomTimelineAroundEvent.mockResolvedValue({ subscriptionId: "focused", initialEvents: [saved, newer] });
  bridgeMocks.paginateForward.mockResolvedValue({ hitBoundary: true });
  bridgeMocks.openRoomTimeline.mockResolvedValue({ subscriptionId: "resumed", initialEvents: [saved, newer] });
  await useTimelineStore.getState().openTimelineAroundEvent(clientId, roomId, saved.remote_event_id!);
  await useTimelineStore.getState().paginateForward(clientId, roomId);
  const timeline = useTimelineStore.getState().timelines[key]!;
  expect(timeline.hitEnd).toBe(true);
  expect(timeline.mode.kind).toBe("live");
  expect(buildTimelineRoomViewState({ roomId, timeline }).isViewingHistory).toBe(false);
  expect(bridgeMocks.openRoomTimeline).toHaveBeenCalled();
  useTimelineStore.getState().applyDiffs(clientId, roomId, [{ op: "PushBack", value: { type: "Event", event: textEvent("$incoming", "Synced") } }]);
  expect(useTimelineStore.getState().timelines[key]?.events.map(e => e.remote_event_id)).toEqual(["$saved", "$newer", "$incoming"]);
});

it("waits for forward pagination before positioning a loaded target", async () => {
  bridgeMocks.openRoomTimeline.mockResolvedValue({ subscriptionId: "live", initialEvents: [newer] });
  bridgeMocks.openRoomTimelineAroundEvent.mockResolvedValue({ subscriptionId: "focused", initialEvents: [saved, newer] });
  const pagination = deferred<{ hitBoundary: boolean }>();
  bridgeMocks.paginateForward.mockReturnValue(pagination.promise);
  useTimelineStore.getState().requestEventFocus(clientId, roomId, "$saved", 12);
  await act(async () => root.render(<Host startPaginationIn="event" />));
  const timeline = useTimelineStore.getState().timelines[key]!;
  expect(timeline.events.some((event) => event.remote_event_id === "$saved")).toBe(true);
  expect(timeline.window.loadingAfter).toBe(true);
  expect(container.textContent).toBe("available");
  expect(useTimelineStore.getState().focusRequests[key]).toBeDefined();
  await act(async () => { pagination.resolve({ hitBoundary: false }); await pagination.promise; });
  await act(async () => { vi.advanceTimersByTime(600); });
  expect(useTimelineStore.getState().focusRequests[key]).toBeUndefined();
});

it("waits in live mode when a loaded target is temporarily busy", async () => {
  bridgeMocks.openRoomTimeline.mockResolvedValue({ subscriptionId: "live", initialEvents: [saved, newer] });
  bridgeMocks.openRoomTimelineAroundEvent.mockResolvedValue({ subscriptionId: "focused", initialEvents: [saved, newer] });
  const pagination = deferred<{ hitBoundary: boolean }>();
  bridgeMocks.paginateBackward.mockReturnValue(pagination.promise);
  useTimelineStore.getState().requestEventFocus(clientId, roomId, "$saved", 12);
  await act(async () => root.render(<Host startPaginationIn="live" />));
  expect(bridgeMocks.openRoomTimelineAroundEvent).not.toHaveBeenCalled();
  expect(useTimelineStore.getState().timelines[key]?.mode.kind).toBe("live");
  await act(async () => { pagination.resolve({ hitBoundary: false }); await pagination.promise; });
  await act(async () => { vi.advanceTimersByTime(600); });
  expect(useTimelineStore.getState().focusRequests[key]).toBeUndefined();
});

it("saves a rendered remote anchor at the live bottom", async () => {
  const state: TimelineEventData = { ...saved, content: { type: "State", state_type: "m.room.topic", description: "topic" } };
  const node = document.createElement("div");
  node.innerHTML = '<div data-timeline-remote-event-id="$visible">Visible message</div>';
  const events = [textEvent("$visible", "Synced"), state];
  let capture = () => {};
  function Capture() {
    capture = useDurableReadingPosition({ clientId, roomId, events, canFollowLatest: true, positionBlocked: false,
      scrollPanelRef: { current: { getScrollNode: () => node, getScrollState: () => ({ stuckAtBottom: true }), isAtBottom: () => true } as unknown as ScrollPanel } });
    return null;
  }
  await act(async () => root.render(<Capture />));
  capture();
  expect(readPosition(clientId, roomId)?.eventId).toBe("$visible");
  const rows = buildMessagePanelRows({ items: events.map(event => ({ type: "Event", event })), eventById: new Map(), hitStart: false, showStateEvents: false });
  expect(rows.some(row => row.kind === "event" && row.event.remote_event_id === "$saved")).toBe(false);
});

it("restores a legacy hidden anchor using a visible boundary", async () => {
  const state: TimelineEventData = { ...saved, content: { type: "State", state_type: "m.room.topic", description: "topic" } };
  bridgeMocks.openRoomTimeline.mockResolvedValue({ subscriptionId: "live", initialEvents: [state, newer] });
  bridgeMocks.openRoomTimelineAroundEvent.mockResolvedValue({ subscriptionId: "focused", initialEvents: [state, newer] });
  useTimelineStore.getState().requestEventFocus(clientId, roomId, "$saved", 12, true);
  await act(async () => root.render(<Host hideState />));
  await act(async () => { vi.advanceTimersByTime(600); });
  await act(async () => { vi.advanceTimersByTime(600); });
  expect(useTimelineStore.getState().timelines[key]!.events.some(e => e.remote_event_id === "$saved")).toBe(true);
  expect(container.textContent).toBe("available");
  expect(useTimelineStore.getState().focusRequests[key]).toBeUndefined();
});

it("reports a failed focused open while preserving the previous live state", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  bridgeMocks.openRoomTimeline.mockResolvedValue({ subscriptionId: "live", initialEvents: [newer] });
  bridgeMocks.openRoomTimelineAroundEvent.mockRejectedValue(new Error("Temporary network failure"));
  await useTimelineStore.getState().openTimeline(clientId, roomId);
  await expect(useTimelineStore.getState().openTimelineAroundEvent(clientId, roomId, "$saved")).resolves.toBe("failed");
  expect(useTimelineStore.getState().timelines[key]?.mode).toEqual({ kind: "live" });
  expect(useTimelineStore.getState().timelines[key]?.lifecycle).toBe("ready");
});


it("keeps network failure retryable through incoming updates and settles on retry", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  bridgeMocks.openRoomTimeline.mockResolvedValue({ subscriptionId: "live", initialEvents: [newer] });
  bridgeMocks.openRoomTimelineAroundEvent.mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ subscriptionId: "retry", initialEvents: [saved, newer] });
  useTimelineStore.getState().requestEventFocus(clientId, roomId, "$saved", 12);
  await act(async () => root.render(<Host />));
  expect(container.textContent).toBe("retryable");
  await act(async () => useTimelineStore.getState().applyDiffs(clientId, roomId,
    [{ op: "PushBack", value: { type: "Event", event: textEvent("$incoming", "Synced") } }]));
  expect(bridgeMocks.openRoomTimelineAroundEvent).toHaveBeenCalledTimes(1);
  await act(async () => focusControls.retry());
  await act(async () => { vi.advanceTimersByTime(600); });
  expect(container.textContent).toBe("available");
  expect(useTimelineStore.getState().focusRequests[key]).toBeUndefined();
  expect(useTimelineStore.getState().timelines[key]?.openError).toBeUndefined();
});

it("reports an authoritative missing event and clears that warning after a newer focus succeeds", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  bridgeMocks.openRoomTimeline.mockResolvedValue({ subscriptionId: "live", initialEvents: [newer] });
  bridgeMocks.openRoomTimelineAroundEvent.mockRejectedValue(new CoreCommandError({ kind: "MatrixApi", code: null,
    matrixErrorCode: "M_NOT_FOUND", httpStatusCode: 404, message: "Failed to open timeline" }));
  useTimelineStore.getState().requestEventFocus(clientId, roomId, "$saved", 12);
  await act(async () => root.render(<Host />));
  expect(container.textContent).toBe("unavailable");
  expect(useTimelineStore.getState().timelines[key]?.openError).toBe(false);
  await act(async () => useTimelineStore.getState().requestEventFocus(clientId, roomId, "$newer", 12));
  await act(async () => { vi.advanceTimersByTime(600); });
  expect(container.textContent).toBe("available");
  expect(useTimelineStore.getState().focusRequests[key]).toBeUndefined();
});

it("waits for a superseded focused open before placing the newer request", async () => {
  const focused = deferred<{ subscriptionId: string; initialEvents: TimelineEventData[] }>();
  bridgeMocks.openRoomTimeline.mockResolvedValue({ subscriptionId: "live", initialEvents: [] });
  bridgeMocks.openRoomTimelineAroundEvent.mockReturnValue(focused.promise);
  useTimelineStore.getState().requestEventFocus(clientId, roomId, "$saved", 12);
  await act(async () => root.render(<Host />));
  await act(async () => useTimelineStore.getState().requestEventFocus(clientId, roomId, "$newer", 27));
  expect(bridgeMocks.openRoomTimelineAroundEvent).toHaveBeenCalledOnce();
  await act(async () => { focused.resolve({ subscriptionId: "focus", initialEvents: [saved, newer] }); await focused.promise; });
  await act(async () => { vi.advanceTimersByTime(600); });
  expect(container.textContent).toBe("available");
  expect(useTimelineStore.getState().focusRequests[key]).toBeUndefined();
  expect(bridgeMocks.openRoomTimelineAroundEvent).toHaveBeenCalledOnce();
});
