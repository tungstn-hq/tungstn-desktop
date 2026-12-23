import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TimelineEventData } from "@/core/types";
import { createTimelineWindowState } from "./timeline-window-controller";
import {
  bridgeMocks,
  deferred,
  itemIds,
  setupTimelineStoreTest,
  textEvent,
  timelineFromEvents,
  timelineItemsFromIds,
  timelineWithWindow,
} from "./timeline-store-test-harness";
import { timelineRoomKey, useTimelineStore } from "./timeline-store";

beforeEach(setupTimelineStoreTest);

describe("focused timeline backward pagination", () => {
  it("serves older active-window rows from before cache before bridge pagination", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const beforeCache = timelineItemsFromIds(["$1", "$2"]);
    const active = timelineItemsFromIds(["$3", "$4"]);
    const window = {
      ...createTimelineWindowState({ items: active, hitStart: false, hitEnd: true }),
      beforeCache,
    };

    useTimelineStore.setState({
      timelines: {
        [key]: timelineWithWindow({
          items: [...beforeCache, ...active],
          window,
          hitStart: false,
          hitEnd: true,
        }),
      },
    });

    await useTimelineStore.getState().paginateBackward("client-1", "!room:example.com");

    expect(bridgeMocks.paginateBackward).not.toHaveBeenCalled();
    const timeline = useTimelineStore.getState().timelines[key];
    expect(itemIds(timeline?.window.activeItems)).toEqual([
      "$1",
      "$2",
      "$3",
      "$4",
    ]);
    expect(timeline?.window.beforeCache).toHaveLength(0);
    expect(timeline?.hitStart).toBe(false);
    expect(timeline?.lifecycle).toBe("ready");
  });

  it("serves older rows from loaded timeline items when the side cache was capped", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const items = timelineItemsFromIds(["$1", "$2", "$3", "$4"]);
    const active = items.slice(2);
    const window = createTimelineWindowState({ items: active, hitStart: true, hitEnd: true });

    useTimelineStore.setState({
      timelines: {
        [key]: timelineWithWindow({
          items,
          window,
          hitStart: true,
          hitEnd: true,
        }),
      },
    });

    await useTimelineStore.getState().paginateBackward("client-1", "!room:example.com");

    expect(bridgeMocks.paginateBackward).not.toHaveBeenCalled();
    const timeline = useTimelineStore.getState().timelines[key];
    expect(itemIds(timeline?.window.activeItems)).toEqual(["$1", "$2", "$3", "$4"]);
    expect(timeline?.hitStart).toBe(true);
  });

  it("falls back to bridge pagination when older cache cannot satisfy the active boundary", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    bridgeMocks.paginateBackward.mockResolvedValue({
      requestId: "backward-test",
      direction: "Backward",
      hitBoundary: true,
      requestedLimit: 20,
      itemCountBefore: 2,
      itemCountAfter: 2,
      firstItemIdBefore: "$1",
      firstItemIdAfter: "$1",
      lastItemIdBefore: "$2",
      lastItemIdAfter: "$2",
      generation: 1,
    });

    useTimelineStore.setState({
      timelines: {
        [key]: timelineFromEvents([
          textEvent("$1", "Synced", "one"),
          textEvent("$2", "Synced", "two"),
        ]),
      },
    });

    await useTimelineStore.getState().paginateBackward("client-1", "!room:example.com");

    expect(bridgeMocks.paginateBackward).toHaveBeenCalledWith(
      "client-1",
      "!room:example.com",
      expect.objectContaining({ limit: 20, reason: "Wheel" }),
    );
    expect(useTimelineStore.getState().timelines[key]?.hitStart).toBe(true);
    expect(useTimelineStore.getState().timelines[key]?.window.hitStart).toBe(true);
  });

  it("passes explicit backward pagination reasons through to the bridge", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    bridgeMocks.paginateBackward.mockResolvedValue({
      requestId: "scrollbar-prefetch-test",
      direction: "Backward",
      hitBoundary: false,
      requestedLimit: 20,
      itemCountBefore: 2,
      itemCountAfter: 2,
      firstItemIdBefore: "$1",
      firstItemIdAfter: "$1",
      lastItemIdBefore: "$2",
      lastItemIdAfter: "$2",
      generation: 1,
    });
    useTimelineStore.setState({
      timelines: {
        [key]: timelineFromEvents([
          textEvent("$1", "Synced", "one"),
          textEvent("$2", "Synced", "two"),
        ]),
      },
    });

    await useTimelineStore
      .getState()
      .paginateBackward("client-1", "!room:example.com", { reason: "ScrollbarPrefetch" });

    expect(bridgeMocks.paginateBackward).toHaveBeenCalledWith(
      "client-1",
      "!room:example.com",
      expect.objectContaining({ limit: 20, reason: "ScrollbarPrefetch" }),
    );
  });

  it("keeps RoomTimeline.hitStart false when hitBoundary arrives with unrendered older items or queued diffs", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const request = deferred<{
      requestId: string;
      direction: "Backward";
      hitBoundary: boolean;
      requestedLimit: number;
      itemCountBefore: number;
      itemCountAfter: number;
      firstItemIdBefore: string;
      firstItemIdAfter: string;
      lastItemIdBefore: string;
      lastItemIdAfter: string;
      generation: number;
    }>();
    bridgeMocks.paginateBackward.mockReturnValueOnce(request.promise);
    useTimelineStore.setState({
      timelines: {
        [key]: timelineFromEvents([
          textEvent("$3", "Synced", "three"),
          textEvent("$4", "Synced", "four"),
        ]),
      },
    });

    // Pause DOM mutations and start backward pagination.
    useTimelineStore.getState().setRoomDomMutationPaused("client-1", "!room:example.com", true);
    const paginate = useTimelineStore.getState().paginateBackward("client-1", "!room:example.com");

    // Diffs arrive while paused, so they stay queued in queuedTimelineDiffs.
    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [{
      op: "Reset",
      values: [
        { type: "Event", event: textEvent("$1", "Synced", "one") },
        { type: "Event", event: textEvent("$2", "Synced", "two") },
        { type: "Event", event: textEvent("$3", "Synced", "three") },
        { type: "Event", event: textEvent("$4", "Synced", "four") },
      ],
    }]);

    request.resolve({
      requestId: "backward-paused-boundary",
      direction: "Backward",
      hitBoundary: true,
      requestedLimit: 20,
      itemCountBefore: 2,
      itemCountAfter: 4,
      firstItemIdBefore: "$3",
      firstItemIdAfter: "$1",
      lastItemIdBefore: "$4",
      lastItemIdAfter: "$4",
      generation: 1,
    });
    await paginate;

    // Backend confirmed hitBoundary, so window.hitStart is true,
    // but RoomTimeline.hitStart must remain false while queued diffs are unrendered!
    let timeline = useTimelineStore.getState().timelines[key];
    expect(timeline?.window.hitStart).toBe(true);
    expect(timeline?.hitStart).toBe(false);

    // Unpausing commits the queued diffs and surfaces hitStart = true once at start.
    useTimelineStore.getState().setRoomDomMutationPaused("client-1", "!room:example.com", false);
    timeline = useTimelineStore.getState().timelines[key];
    expect(itemIds(timeline?.window.activeItems)).toEqual(["$1", "$2", "$3", "$4"]);
    expect(timeline?.hitStart).toBe(true);
  });

  it("derives RoomTimeline.hitStart from window boundaries when beforeCache appears before network completion", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const request = deferred<{
      requestId: string;
      direction: "Backward";
      hitBoundary: boolean;
      requestedLimit: number;
      itemCountBefore: number;
      itemCountAfter: number;
      firstItemIdBefore: string;
      firstItemIdAfter: string;
      lastItemIdBefore: string;
      lastItemIdAfter: string;
      generation: number;
    }>();
    bridgeMocks.paginateBackward.mockReturnValueOnce(request.promise);
    useTimelineStore.setState({
      timelines: {
        [key]: timelineFromEvents([
          textEvent("$3", "Synced", "three"),
          textEvent("$4", "Synced", "four"),
        ]),
      },
    });

    const paginate = useTimelineStore.getState().paginateBackward("client-1", "!room:example.com");

    // Simulate older items residing in beforeCache / earlier in loaded items when RPC resolves.
    useTimelineStore.setState((state) => {
      const current = state.timelines[key]!;
      const older = timelineItemsFromIds(["$1", "$2"]);
      return {
        timelines: {
          ...state.timelines,
          [key]: {
            ...current,
            items: [...older, ...current.items],
            window: {
              ...current.window,
              beforeCache: older,
            },
          },
        },
      };
    });

    request.resolve({
      requestId: "backward-before-cache",
      direction: "Backward",
      hitBoundary: true,
      requestedLimit: 20,
      itemCountBefore: 2,
      itemCountAfter: 4,
      firstItemIdBefore: "$3",
      firstItemIdAfter: "$1",
      lastItemIdBefore: "$4",
      lastItemIdAfter: "$4",
      generation: 1,
    });
    await paginate;

    let timeline = useTimelineStore.getState().timelines[key];
    expect(timeline?.window.hitStart).toBe(true);
    expect(timeline?.hitStart).toBe(false);

    // Next backward paginate serves from beforeCache and now reaches the real start.
    await useTimelineStore.getState().paginateBackward("client-1", "!room:example.com");
    timeline = useTimelineStore.getState().timelines[key];
    expect(itemIds(timeline?.window.activeItems)).toEqual(["$1", "$2", "$3", "$4"]);
    expect(timeline?.hitStart).toBe(true);
  });

  it("awaits an in-flight warm refresh before paginating backward instead of stalling", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const cachedEvent = textEvent("$cached", "Synced", "cached");
    const reopen = deferred<{
      subscriptionId: string;
      initialItems: { type: "Event"; event: TimelineEventData }[];
      initialEvents: TimelineEventData[];
      generation?: number;
    }>();
    useTimelineStore.setState({
      timelines: { [key]: timelineFromEvents([cachedEvent]) },
      roomOrder: [key],
    });
    bridgeMocks.openRoomTimeline.mockReturnValueOnce(reopen.promise);
    bridgeMocks.paginateBackward.mockResolvedValueOnce({
      requestId: "backward-after-warm",
      direction: "Backward",
      hitBoundary: true,
      requestedLimit: 20,
      itemCountBefore: 1,
      itemCountAfter: 1,
      firstItemIdBefore: "$cached",
      firstItemIdAfter: "$cached",
      lastItemIdBefore: "$cached",
      lastItemIdAfter: "$cached",
      generation: 2,
    });

    const openPromise = useTimelineStore.getState().openTimeline("client-1", "!room:example.com");
    expect(useTimelineStore.getState().timelines[key]?.lifecycle).toBe("warm-refreshing");

    const paginatePromise = useTimelineStore.getState().paginateBackward("client-1", "!room:example.com");
    expect(bridgeMocks.paginateBackward).not.toHaveBeenCalled();

    reopen.resolve({
      subscriptionId: "sub-warm-2",
      initialItems: [{ type: "Event", event: cachedEvent }],
      initialEvents: [],
      generation: 2,
    });
    await Promise.all([openPromise, paginatePromise]);

    expect(bridgeMocks.paginateBackward).toHaveBeenCalledTimes(1);
    expect(useTimelineStore.getState().timelines[key]?.hitStart).toBe(true);
  });

  it("aborts warm-refreshing backward pagination when live open fails, is superseded, or room clears", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const cachedEvent = textEvent("$cached", "Synced", "cached");

    // Case 1: live open fails (openError: true) -> must not fire paginateBackward RPC
    const failedOpen = deferred<{
      subscriptionId: string;
      initialItems: { type: "Event"; event: TimelineEventData }[];
      initialEvents: TimelineEventData[];
      generation?: number;
    }>();
    useTimelineStore.setState({
      timelines: { [key]: timelineFromEvents([cachedEvent]) },
      roomOrder: [key],
    });
    bridgeMocks.openRoomTimeline.mockReturnValueOnce(failedOpen.promise);
    const openFailPromise = useTimelineStore.getState().openTimeline("client-1", "!room:example.com");
    const pagFailPromise = useTimelineStore.getState().paginateBackward("client-1", "!room:example.com");
    failedOpen.reject(new Error("boom"));
    await Promise.all([openFailPromise, pagFailPromise]);
    expect(bridgeMocks.paginateBackward).not.toHaveBeenCalled();

    // Case 2: superseded by openTimelineAroundEvent -> must not leak onto focused timeline
    const slowLive = deferred<{
      subscriptionId: string;
      initialItems: { type: "Event"; event: TimelineEventData }[];
      initialEvents: TimelineEventData[];
      generation?: number;
    }>();
    useTimelineStore.setState({
      timelines: { [key]: timelineFromEvents([cachedEvent]) },
      roomOrder: [key],
    });
    bridgeMocks.openRoomTimeline.mockReturnValueOnce(slowLive.promise);
    bridgeMocks.openRoomTimelineAroundEvent.mockResolvedValueOnce({
      subscriptionId: "sub-focused",
      initialItems: [{ type: "Event", event: textEvent("$target", "Synced", "target") }],
      initialEvents: [],
      generation: 9,
    });
    const liveOpenPromise = useTimelineStore.getState().openTimeline("client-1", "!room:example.com");
    const stalePaginate = useTimelineStore.getState().paginateBackward("client-1", "!room:example.com");
    await useTimelineStore.getState().openTimelineAroundEvent("client-1", "!room:example.com", "$target");
    await stalePaginate;
    expect(bridgeMocks.paginateBackward).not.toHaveBeenCalled();
    slowLive.resolve({
      subscriptionId: "sub-stale",
      initialItems: [{ type: "Event", event: cachedEvent }],
      initialEvents: [],
      generation: 2,
    });
    await liveOpenPromise;
    expect(bridgeMocks.paginateBackward).not.toHaveBeenCalled();

    // Case 3: clearRoom immediately wakes waiting paginateBackward without awaiting abandoned open RPC
    const hungOpen = deferred<{
      subscriptionId: string;
      initialItems: { type: "Event"; event: TimelineEventData }[];
      initialEvents: TimelineEventData[];
      generation?: number;
    }>();
    useTimelineStore.setState({
      timelines: { [key]: timelineFromEvents([cachedEvent]) },
      roomOrder: [key],
    });
    bridgeMocks.openRoomTimeline.mockReturnValueOnce(hungOpen.promise);
    void useTimelineStore.getState().openTimeline("client-1", "!room:example.com");
    const clearPaginate = useTimelineStore.getState().paginateBackward("client-1", "!room:example.com");
    let settled = false;
    const tracked = clearPaginate.then(() => { settled = true; });
    useTimelineStore.getState().clearRoom("client-1", "!room:example.com");
    await tracked;
    expect(settled).toBe(true);
    expect(bridgeMocks.paginateBackward).not.toHaveBeenCalled();
  });

  it("deduplicates concurrent backward pagination calls triggered during warm-refreshing", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const cachedEvent = textEvent("$cached", "Synced", "cached");
    const reopen = deferred<{
      subscriptionId: string;
      initialItems: { type: "Event"; event: TimelineEventData }[];
      initialEvents: TimelineEventData[];
      generation?: number;
    }>();
    useTimelineStore.setState({
      timelines: { [key]: timelineFromEvents([cachedEvent]) },
      roomOrder: [key],
    });
    bridgeMocks.openRoomTimeline.mockReturnValueOnce(reopen.promise);
    bridgeMocks.paginateBackward.mockResolvedValue({
      requestId: "backward-dedupe",
      direction: "Backward",
      hitBoundary: false,
      requestedLimit: 20,
      itemCountBefore: 1,
      itemCountAfter: 1,
      firstItemIdBefore: "$cached",
      firstItemIdAfter: "$cached",
      lastItemIdBefore: "$cached",
      lastItemIdAfter: "$cached",
      generation: 2,
    });

    const openPromise = useTimelineStore.getState().openTimeline("client-1", "!room:example.com");
    const first = useTimelineStore.getState().paginateBackward("client-1", "!room:example.com");
    const second = useTimelineStore.getState().paginateBackward("client-1", "!room:example.com");
    reopen.resolve({
      subscriptionId: "sub-warm-dedupe",
      initialItems: [{ type: "Event", event: cachedEvent }],
      initialEvents: [],
      generation: 2,
    });
    await Promise.all([openPromise, first, second]);

    expect(bridgeMocks.paginateBackward).toHaveBeenCalledTimes(1);
  });

  it("keeps hitStart false on beforeCache and loaded-items serve paths while diffs are queued", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const beforeCache = timelineItemsFromIds(["$2"]);
    const active = timelineItemsFromIds(["$3", "$4"]);
    const window = {
      ...createTimelineWindowState({ items: active, hitStart: true, hitEnd: true }),
      beforeCache,
    };
    useTimelineStore.setState({
      timelines: {
        [key]: timelineWithWindow({
          items: [...beforeCache, ...active],
          window,
          hitStart: false,
          hitEnd: true,
        }),
      },
    });

    useTimelineStore.getState().setRoomDomMutationPaused("client-1", "!room:example.com", true);
    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [{
      op: "Reset",
      values: timelineItemsFromIds(["$1", "$2", "$3", "$4"]),
    }]);

    await useTimelineStore.getState().paginateBackward("client-1", "!room:example.com");
    expect(useTimelineStore.getState().timelines[key]?.hitStart).toBe(false);

    // Also test the loaded-items serve path when beforeCache is empty
    const loadedItems = timelineItemsFromIds(["$2", "$3", "$4"]);
    useTimelineStore.setState({
      timelines: {
        [key]: timelineWithWindow({
          items: loadedItems,
          window: createTimelineWindowState({ items: loadedItems.slice(1), hitStart: true, hitEnd: true }),
          hitStart: false,
          hitEnd: true,
        }),
      },
    });
    await useTimelineStore.getState().paginateBackward("client-1", "!room:example.com");
    expect(useTimelineStore.getState().timelines[key]?.hitStart).toBe(false);
    expect(useTimelineStore.getState().timelines[key]?.hitEnd).toBe(false);
  });

  it("returns false when backward pagination fails so ScrollPanel stops retrying", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    bridgeMocks.paginateBackward.mockRejectedValueOnce(new Error("Failed to load more messages"));

    useTimelineStore.setState({
      timelines: {
        [key]: timelineFromEvents([textEvent("$1", "Synced", "one")]),
      },
    });

    try {
      const canContinue = await useTimelineStore
        .getState()
        .paginateBackward("client-1", "!room:example.com");
      expect(canContinue).toBe(false);
      expect(useTimelineStore.getState().timelines[key]?.window.loadingBefore).toBe(false);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("forwards includeStateEvents and returns false on scanBudgetExhausted, hitBoundary, or zero progress", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    useTimelineStore.setState({
      timelines: {
        [key]: timelineFromEvents([textEvent("$1", "Synced", "one")]),
      },
    });

    bridgeMocks.paginateBackward.mockResolvedValueOnce({
      requestId: "budget-exhausted",
      direction: "Backward",
      hitBoundary: false,
      visibleItemsAdded: 0,
      scanBudgetExhausted: true,
      requestedLimit: 20,
      itemCountBefore: 1,
      itemCountAfter: 21,
      firstItemIdBefore: "$1",
      firstItemIdAfter: "$1",
      lastItemIdBefore: "$1",
      lastItemIdAfter: "$1",
      generation: 1,
    });

    const afterBudgetExhausted = await useTimelineStore
      .getState()
      .paginateBackward("client-1", "!room:example.com", {
        reason: "ViewportFill",
        includeStateEvents: true,
      });
    expect(afterBudgetExhausted).toBe(false);
    expect(bridgeMocks.paginateBackward).toHaveBeenLastCalledWith(
      "client-1",
      "!room:example.com",
      expect.objectContaining({
        reason: "ViewportFill",
        includeStateEvents: true,
      }),
    );

    // Zero store-level progress without hitBoundary also returns false.
    bridgeMocks.paginateBackward.mockResolvedValueOnce({
      requestId: "zero-progress",
      direction: "Backward",
      hitBoundary: false,
      visibleItemsAdded: 0,
      scanBudgetExhausted: false,
      requestedLimit: 20,
      itemCountBefore: 1,
      itemCountAfter: 1,
      firstItemIdBefore: "$1",
      firstItemIdAfter: "$1",
      lastItemIdBefore: "$1",
      lastItemIdAfter: "$1",
      generation: 1,
    });

    const afterZeroProgress = await useTimelineStore
      .getState()
      .paginateBackward("client-1", "!room:example.com", { reason: "Wheel" });
    expect(afterZeroProgress).toBe(false);

    // Real store progress returns true so callers may continue when needed.
    bridgeMocks.paginateBackward.mockImplementationOnce(async () => {
      useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [{
        op: "PushFront",
        value: { type: "Event", event: textEvent("$0", "Synced", "older") },
      }]);
      return {
        requestId: "real-progress",
        direction: "Backward",
        hitBoundary: false,
        visibleItemsAdded: 1,
        scanBudgetExhausted: false,
        requestedLimit: 20,
        itemCountBefore: 1,
        itemCountAfter: 2,
        firstItemIdBefore: "$1",
        firstItemIdAfter: "$0",
        lastItemIdBefore: "$1",
        lastItemIdAfter: "$1",
        generation: 1,
      };
    });

    const afterProgress = await useTimelineStore
      .getState()
      .paginateBackward("client-1", "!room:example.com", { reason: "Wheel" });
    expect(afterProgress).toBe(true);
  });
});
