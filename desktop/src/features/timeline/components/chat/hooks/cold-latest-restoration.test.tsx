// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { bridgeMocks, deferred, setupTimelineStoreTest, textEvent, timelineFromEvents } from "@/features/timeline/state/timeline-store-test-harness";
import { useTimelineStore, timelineRoomKey } from "@/features/timeline/state/timeline-store";
import { useTimelineRoomActions, useTimelineRoomViewState } from "@/features/timeline/state/timeline-store-access";
import { useTimelineFocusRequest } from "@/features/timeline/components/chat/hooks/use-timeline-focus-request";
import { useTimelineLifecycle } from "@/features/timeline/components/chat/hooks/use-timeline-lifecycle";

it("cold latest restoration finishes following the live timeline", async () => {
  setupTimelineStoreTest();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => { callback(0); return 1; });
  type Snapshot = Awaited<ReturnType<typeof bridgeMocks.openRoomTimeline>>;
  const live = deferred<Snapshot>(); const focused = deferred<Snapshot>();
  bridgeMocks.openRoomTimeline.mockReturnValue(live.promise);
  bridgeMocks.openRoomTimelineAroundEvent.mockReturnValue(focused.promise);
  const clientId = "client-1", roomId = "!room:example.com";
  useTimelineStore.getState().requestEventFocus(clientId, roomId, "$saved", 12, true);
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  function Host() {
    const view = useTimelineRoomViewState(clientId, roomId);
    const actions = useTimelineRoomActions();
    const panel = useRef({ scrollToBottom: vi.fn(), scrollToEvent: vi.fn(() => true) });
    const timelineReady = useTimelineLifecycle({ clientId, roomId, openTimeline: actions.openTimeline, closeTimeline: actions.closeTimeline });
    useTimelineFocusRequest({ clientId, roomId, events: view.events, isRefreshing: view.isRefreshing || !timelineReady,
      clearEventFocusRequest: actions.clearEventFocusRequest, openTimelineAroundEvent: actions.openTimelineAroundEvent,
      pendingFocusRequest: view.focusRequest, revealLoadedEvent: actions.revealLoadedEvent, timelinePanelRef: panel });
    return null;
  }
  try {
    await act(async () => root.render(<Host />));
    const initialEvents = [textEvent("$saved", "Synced")];
    await act(async () => { live.resolve({ subscriptionId: "live", initialItems: [], initialEvents }); await live.promise; });
    await act(async () => { focused.resolve({ subscriptionId: "focused", initialItems: [], initialEvents }); await focused.promise; });
    const timeline = useTimelineStore.getState().timelines[timelineRoomKey(clientId, roomId)];
    expect(timeline?.mode.kind).toBe("live");
  } finally {
    await act(async () => root.unmount()); container.remove();
    useTimelineStore.getState().clearAll(); vi.restoreAllMocks();
  }
});

it.each([900, 1100])("restores after leaving and reentering during a pending open (%sms away)", async (awayMs) => {
  setupTimelineStoreTest();
  vi.useFakeTimers();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => { callback(0); return 1; });
  type Snapshot = Awaited<ReturnType<typeof bridgeMocks.openRoomTimeline>>;
  const firstOpen = deferred<Snapshot>();
  const secondOpen = deferred<Snapshot>();
  const otherOpen = deferred<Snapshot>();
  const clientId = "client-1", roomId = "!room:example.com";
  let roomOpenCount = 0;
  bridgeMocks.openRoomTimeline.mockImplementation((_clientId, requestedRoomId) => {
    if (requestedRoomId !== roomId) return otherOpen.promise;
    return ++roomOpenCount === 1 ? firstOpen.promise : secondOpen.promise;
  });
  const scrollToEvent = vi.fn(() => true);
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  function Host({ roomId }: { roomId: string }) {
    const view = useTimelineRoomViewState(clientId, roomId);
    const actions = useTimelineRoomActions();
    const panel = useRef({ scrollToBottom: vi.fn(), scrollToEvent });
    const timelineReady = useTimelineLifecycle({ clientId, roomId, openTimeline: actions.openTimeline, closeTimeline: actions.closeTimeline });
    const focus = useTimelineFocusRequest({ clientId, roomId, events: view.events, isRefreshing: view.isRefreshing || !timelineReady,
      clearEventFocusRequest: actions.clearEventFocusRequest, openTimelineAroundEvent: actions.openTimelineAroundEvent,
      pendingFocusRequest: view.focusRequest, revealLoadedEvent: actions.revealLoadedEvent, timelinePanelRef: panel });
    return <span>{focus.unavailable ? "unavailable" : "available"}</span>;
  }
  try {
    await act(async () => root.render(<Host key={roomId} roomId={roomId} />));
    await act(async () => root.render(<Host key="other" roomId="!other:example.com" />));
    await act(async () => vi.advanceTimersByTime(awayMs));
    await act(async () => {
      useTimelineStore.getState().requestEventFocus(clientId, roomId, "$saved", 12);
      root.render(<Host key={roomId} roomId={roomId} />);
    });
    expect(roomOpenCount).toBe(awayMs < 1000 ? 1 : 2);
    expect(scrollToEvent).not.toHaveBeenCalled();
    const initialEvents = [textEvent("$saved", "Synced")];
    await act(async () => {
      firstOpen.resolve({ subscriptionId: "first", initialEvents });
      await firstOpen.promise;
    });
    if (awayMs > 1000) {
      expect(scrollToEvent).not.toHaveBeenCalled();
      expect(bridgeMocks.unsubscribe).toHaveBeenCalledWith("first");
      await act(async () => {
        secondOpen.resolve({ subscriptionId: "second", initialEvents });
        await secondOpen.promise;
      });
    }
    expect(scrollToEvent).toHaveBeenCalledOnce();
    expect(bridgeMocks.openRoomTimelineAroundEvent).not.toHaveBeenCalled();
    expect(useTimelineStore.getState().focusRequests[timelineRoomKey(clientId, roomId)]).toBeUndefined();
    expect(container.textContent).toBe("available");
  } finally {
    await act(async () => root.unmount()); container.remove();
    useTimelineStore.getState().clearAll(); vi.restoreAllMocks(); vi.useRealTimers();
  }
});

it.each([
  ["live", false], ["event", false], ["live", true], ["event", true],
] as const)("waits for the fresh snapshot when returning to a cached %s timeline (latest: %s)", async (mode, restoreLatest) => {
  setupTimelineStoreTest();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => { callback(0); return 1; });
  type Snapshot = Awaited<ReturnType<typeof bridgeMocks.openRoomTimeline>>;
  const live = deferred<Snapshot>();
  const focused = deferred<Snapshot>();
  bridgeMocks.openRoomTimeline.mockReturnValue(live.promise);
  bridgeMocks.openRoomTimelineAroundEvent.mockReturnValue(focused.promise);
  const clientId = "client-1", roomId = "!room:example.com";
  const key = timelineRoomKey(clientId, roomId);
  const saved = textEvent("$saved", "Synced");
  useTimelineStore.setState({ timelines: { [key]: {
    ...timelineFromEvents([saved]),
    mode: mode === "live" ? { kind: "live" } : { kind: "event", eventId: "$saved" },
  } } });
  useTimelineStore.getState().requestEventFocus(clientId, roomId, "$saved", 12, restoreLatest);
  const scrollToEvent = vi.fn(() => true);
  const scrollToBottom = vi.fn();
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  function Host() {
    const view = useTimelineRoomViewState(clientId, roomId);
    const actions = useTimelineRoomActions();
    const panel = useRef({ scrollToBottom, scrollToEvent });
    const timelineReady = useTimelineLifecycle({ clientId, roomId, openTimeline: actions.openTimeline, closeTimeline: actions.closeTimeline });
    const focus = useTimelineFocusRequest({ clientId, roomId, events: view.events, isRefreshing: view.isRefreshing || !timelineReady,
      clearEventFocusRequest: actions.clearEventFocusRequest, openTimelineAroundEvent: actions.openTimelineAroundEvent,
      pendingFocusRequest: view.focusRequest, revealLoadedEvent: actions.revealLoadedEvent, timelinePanelRef: panel });
    return <span>{focus.unavailable ? "unavailable" : "available"}</span>;
  }
  try {
    await act(async () => root.render(<Host />));
    expect(bridgeMocks.openRoomTimelineAroundEvent).not.toHaveBeenCalled();
    expect(scrollToEvent).not.toHaveBeenCalled();
    expect(scrollToBottom).not.toHaveBeenCalled();
    await act(async () => {
      live.resolve({ subscriptionId: "live", initialEvents: [saved, textEvent("$new", "Synced")] });
      await live.promise;
    });
    expect(bridgeMocks.openRoomTimelineAroundEvent).not.toHaveBeenCalled();
    expect(scrollToEvent).toHaveBeenCalledWith("$saved", expect.objectContaining({ viewportOffset: 12 }));
    expect(scrollToBottom).not.toHaveBeenCalled();
    expect(useTimelineStore.getState().focusRequests[key]).toBeUndefined();
    expect(useTimelineStore.getState().timelines[key]?.mode.kind).toBe("live");
    expect(container.textContent).toBe("available");
  } finally {
    await act(async () => root.unmount()); container.remove();
    useTimelineStore.getState().clearAll(); vi.restoreAllMocks();
  }
});
