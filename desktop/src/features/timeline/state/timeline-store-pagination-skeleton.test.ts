import { beforeEach, describe, expect, it, vi } from "vitest";
import { CHAT_SKELETON } from "../components/messages/message-list.constants";
import {
  bridgeMocks,
  deferred,
  itemIds,
  setupTimelineStoreTest,
  textEvent,
  timelineFromEvents,
} from "./timeline-store-test-harness";
import { timelineRoomKey, useTimelineStore } from "./timeline-store";

beforeEach(setupTimelineStoreTest);

describe("focused timeline pagination skeletons", () => {
  it("clears a before skeleton immediately when pagination finishes before feedback is revealed", async () => {
    vi.useFakeTimers();
    try {
      const key = timelineRoomKey("client-1", "!room:example.com");
      const current = textEvent("$current", "Synced", "current");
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
          [key]: timelineFromEvents([current]),
        },
      });

      const paginate = useTimelineStore.getState().paginateBackward("client-1", "!room:example.com");

      let timeline = useTimelineStore.getState().timelines[key];
      const skeletonRow = timeline?.window.activeRows[0];
      expect(timeline?.lifecycle).toBe("ready");
      expect(timeline?.window.loadingBefore).toBe(true);
      expect(skeletonRow?.kind).toBe("skeleton-range");
      expect(skeletonRow?.kind === "skeleton-range" ? skeletonRow.range : null).toMatchObject({
        direction: "before",
        reason: "fast-wheel",
        status: "loading",
        cursorItemId: "$current",
      });

      request.resolve({
        requestId: "backward-test",
        direction: "Backward",
        hitBoundary: false,
        requestedLimit: 20,
        itemCountBefore: 1,
        itemCountAfter: 1,
        firstItemIdBefore: "$current",
        firstItemIdAfter: "$current",
        lastItemIdBefore: "$current",
        lastItemIdAfter: "$current",
        generation: 1,
      });
      await paginate;

      timeline = useTimelineStore.getState().timelines[key];
      expect(timeline?.lifecycle).toBe("ready");
      expect(timeline?.window.skeletonRanges.size).toBe(0);
      expect(timeline?.window.activeRows.map((row) => row.kind)).toEqual(["item"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sizes pending pagination skeletons to the requested minimum height", async () => {
    vi.useFakeTimers();
    try {
      const key = timelineRoomKey("client-1", "!room:example.com");
      const current = textEvent("$current", "Synced", "current");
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
          [key]: timelineFromEvents([current]),
        },
      });

      const minSkeletonHeightPx = 3500;
      const paginate = useTimelineStore
        .getState()
        .paginateBackward("client-1", "!room:example.com", { minSkeletonHeightPx });

      const timeline = useTimelineStore.getState().timelines[key];
      const skeletonRow = timeline?.window.activeRows[0];
      const range = skeletonRow?.kind === "skeleton-range" ? skeletonRow.range : null;
      expect(range?.estimatedTotalHeight).toBeGreaterThanOrEqual(minSkeletonHeightPx);
      expect(range?.estimatedRows.length).toBeGreaterThan(CHAT_SKELETON.pageRows);

      request.resolve({
        requestId: "backward-fill-test",
        direction: "Backward",
        hitBoundary: false,
        requestedLimit: 20,
        itemCountBefore: 1,
        itemCountAfter: 1,
        firstItemIdBefore: "$current",
        firstItemIdAfter: "$current",
        lastItemIdBefore: "$current",
        lastItemIdAfter: "$current",
        generation: 1,
      });
      await paginate;
      await vi.advanceTimersByTimeAsync(CHAT_SKELETON.minVisibleMs);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an auto-clear pagination skeleton visible while DOM mutation is paused", async () => {
    vi.useFakeTimers();
    try {
      const key = timelineRoomKey("client-1", "!room:example.com");
      const current = textEvent("$current", "Synced", "current");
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
          [key]: timelineFromEvents([current]),
        },
      });

      useTimelineStore.getState().setRoomDomMutationPaused("client-1", "!room:example.com", true);
      const paginate = useTimelineStore.getState().paginateBackward("client-1", "!room:example.com");
      const rangeId = Array.from(useTimelineStore.getState().timelines[key]?.window.skeletonRanges.keys() ?? [])[0];

      request.resolve({
        requestId: "backward-paused-test",
        direction: "Backward",
        hitBoundary: false,
        requestedLimit: 20,
        itemCountBefore: 1,
        itemCountAfter: 1,
        firstItemIdBefore: "$current",
        firstItemIdAfter: "$current",
        lastItemIdBefore: "$current",
        lastItemIdAfter: "$current",
        generation: 1,
      });
      await paginate;

      await vi.advanceTimersByTimeAsync(
        CHAT_SKELETON.revealDelayMs + CHAT_SKELETON.minVisibleMs + 100,
      );

      let timeline = useTimelineStore.getState().timelines[key];
      expect(timeline?.window.skeletonRanges.has(rangeId!)).toBe(true);

      useTimelineStore.getState().setRoomDomMutationPaused("client-1", "!room:example.com", false);
      await vi.advanceTimersByTimeAsync(40);

      timeline = useTimelineStore.getState().timelines[key];
      expect(timeline?.window.skeletonRanges.has(rangeId!)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("commits pagination diffs that arrive before feedback is revealed", async () => {
    vi.useFakeTimers();
    try {
      const key = timelineRoomKey("client-1", "!room:example.com");
      const current = textEvent("$current", "Synced", "current");
      const older = textEvent("$older", "Synced", "older");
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
          [key]: timelineFromEvents([current]),
        },
      });

      const paginate = useTimelineStore.getState().paginateBackward("client-1", "!room:example.com");
      useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [{
        op: "Reset",
        values: [
          { type: "Event", event: older },
          { type: "Event", event: current },
        ],
      }]);

      let timeline = useTimelineStore.getState().timelines[key];
      expect(timeline?.events.map((event) => event.event_or_transaction_id)).toEqual(["$older", "$current"]);

      request.resolve({
        requestId: "backward-test",
        direction: "Backward",
        hitBoundary: false,
        requestedLimit: 20,
        itemCountBefore: 1,
        itemCountAfter: 2,
        firstItemIdBefore: "$current",
        firstItemIdAfter: "$older",
        lastItemIdBefore: "$current",
        lastItemIdAfter: "$current",
        generation: 1,
      });
      await paginate;

      timeline = useTimelineStore.getState().timelines[key];
      expect(timeline?.lifecycle).toBe("ready");
      expect(timeline?.window.skeletonRanges.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stages a pending before skeleton after reveal until it has been visible long enough", async () => {
    vi.useFakeTimers();
    try {
      const key = timelineRoomKey("client-1", "!room:example.com");
      const current = textEvent("$current", "Synced", "current");
      const older = textEvent("$older", "Synced", "older");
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
          [key]: timelineFromEvents([current]),
        },
      });

      const paginate = useTimelineStore.getState().paginateBackward("client-1", "!room:example.com");
      expect(useTimelineStore.getState().timelines[key]?.window.activeRows[0]?.kind).toBe("skeleton-range");

      await vi.advanceTimersByTimeAsync(CHAT_SKELETON.revealDelayMs);

      useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [{
        op: "Reset",
        values: [
          { type: "Event", event: older },
          { type: "Event", event: current },
        ],
      }]);

      let timeline = useTimelineStore.getState().timelines[key];
      const stagedRange = timeline?.window.skeletonRanges.values().next().value;
      expect(timeline?.events.map((event) => event.event_or_transaction_id)).toEqual(["$current"]);
      expect(stagedRange?.status).toBe("resolved");
      expect(itemIds(stagedRange?.resolvedItems)).toEqual(["$older"]);

      let settled = false;
      const trackedPaginate = paginate.then(() => {
        settled = true;
      });

      request.resolve({
        requestId: "backward-test",
        direction: "Backward",
        hitBoundary: false,
        requestedLimit: 20,
        itemCountBefore: 1,
        itemCountAfter: 2,
        firstItemIdBefore: "$current",
        firstItemIdAfter: "$older",
        lastItemIdBefore: "$current",
        lastItemIdAfter: "$current",
        generation: 1,
      });
      await Promise.resolve();
      await Promise.resolve();

      timeline = useTimelineStore.getState().timelines[key];
      expect(settled).toBe(false);
      expect(timeline?.lifecycle).toBe("ready");
      expect(timeline?.window.loadingBefore).toBe(true);
      expect(timeline?.events.map((event) => event.event_or_transaction_id)).toEqual(["$current"]);

      await vi.advanceTimersByTimeAsync(CHAT_SKELETON.minVisibleMs);
      await trackedPaginate;

      timeline = useTimelineStore.getState().timelines[key];
      expect(settled).toBe(true);
      expect(timeline?.window.loadingBefore).toBe(false);
      expect(timeline?.events.map((event) => event.event_or_transaction_id)).toEqual(["$older", "$current"]);
      expect(timeline?.window.skeletonRanges.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for deferred skeleton diffs and progressive prepends before resolving hitStart", async () => {
    vi.useFakeTimers();
    try {
      const key = timelineRoomKey("client-1", "!room:example.com");
      const current = textEvent("$current", "Synced", "current");
      const older = Array.from({ length: 10 }, (_, index) => (
        textEvent(`$older-${index}`, "Synced", `older ${index}`)
      ));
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
          [key]: timelineFromEvents([current]),
        },
      });

      let settled = false;
      const paginate = useTimelineStore
        .getState()
        .paginateBackward("client-1", "!room:example.com")
        .then(() => {
          settled = true;
        });

      await vi.advanceTimersByTimeAsync(CHAT_SKELETON.revealDelayMs);

      useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [{
        op: "Reset",
        values: [...older, current].map((event) => ({ type: "Event" as const, event })),
      }]);

      request.resolve({
        requestId: "backward-hit-boundary-test",
        direction: "Backward",
        hitBoundary: true,
        requestedLimit: 20,
        itemCountBefore: 1,
        itemCountAfter: 11,
        firstItemIdBefore: "$current",
        firstItemIdAfter: "$older-0",
        lastItemIdBefore: "$current",
        lastItemIdAfter: "$current",
        generation: 1,
      });
      await Promise.resolve();
      await Promise.resolve();

      // Still waiting for the minimum-visible skeleton timer; hitStart must not be set yet.
      let timeline = useTimelineStore.getState().timelines[key];
      expect(settled).toBe(false);
      expect(timeline?.hitStart).toBe(false);
      expect(timeline?.window.loadingBefore).toBe(true);

      // Releasing deferred diffs commits the first chunk (5 items) and queues the next 5.
      await vi.advanceTimersByTimeAsync(CHAT_SKELETON.minVisibleMs);
      timeline = useTimelineStore.getState().timelines[key];
      expect(settled).toBe(false);
      expect(timeline?.hitStart).toBe(false);
      expect(timeline?.events).toHaveLength(6);

      // Advancing past the progressive prepend drain finishes committing all older items.
      await vi.advanceTimersByTimeAsync(32);
      await paginate;

      timeline = useTimelineStore.getState().timelines[key];
      expect(settled).toBe(true);
      expect(timeline?.window.loadingBefore).toBe(false);
      expect(timeline?.hitStart).toBe(true);
      expect(timeline?.window.hitStart).toBe(true);
      expect(timeline?.events.map((event) => event.event_or_transaction_id)).toEqual([
        ...older.map((event) => event.event_or_transaction_id),
        "$current",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});
