import type { TimelinePaginationReason, TimelineScope, TimelineView } from "@/core/types";
import { timelineItemId } from "@/features/timeline/model/timeline-normalize";
import {
  serveAfterFromLoadedTimelineItems,
  serveBeforeFromLoadedTimelineItems,
  syncTimelineWindowMeta,
  timelineBoundaryFlagsFromWindow,
  type RoomTimeline,
} from "./timeline-room-state";
import {
  serveAfterFromTimelineCache,
  serveBeforeFromTimelineCache,
  timelineWindowReachesLoadedEnd,
} from "./timeline-window-controller";
import {
  insertPaginationSkeletonRange,
  minimumVisibleSkeletonDelay,
  TIMELINE_INTERACTIVE_PAGE_SIZE,
} from "./timeline-skeleton-ranges";
import type { TimelineOpenOutcome } from "./timeline-store-lifecycle-types";
import { TIMELINE_HISTORY_PREPEND_COMMIT } from "./timeline-presentation-policy";

interface TimelinePaginationState {
  timelines: Record<string, RoomTimeline>;
}

type TimelinePaginationSet = (
  updater: (state: TimelinePaginationState) => TimelinePaginationState,
) => void;

interface TimelinePaginationBridgeResult {
  hitBoundary: boolean;
  view?: TimelineView;
  generation?: number;
  itemCountBefore?: number;
  itemCountAfter?: number;
  visibleItemsAdded?: number;
  scanBudgetExhausted?: boolean;
}

function roomPageLease(timeline: RoomTimeline) {
  return timeline.generation === undefined ? {} : { scope: { kind: "room" as const }, generation: timeline.generation };
}

function validateRoomPage(result: TimelinePaginationBridgeResult, clientId: string, roomId: string, generation?: number) {
  if (result.view && (result.view.clientId !== clientId || result.view.roomId !== roomId || result.view.scope.kind !== "room"
      || result.generation !== generation)) throw new Error("Room timeline page was superseded");
}

interface TimelinePaginationActionsOptions {
  timelineRoomKey: (clientId: string, roomId: string) => string;
  getTimeline: (timelineKey: string) => RoomTimeline | undefined;
  setTimelineState: TimelinePaginationSet;
  nextRequestId: (direction: "backward" | "forward") => string;
  paginateBackward: (
    clientId: string,
    roomId: string,
    options: {
      requestId: string;
      reason: TimelinePaginationReason;
      limit: number;
      scope?: TimelineScope;
      generation?: number;
      includeStateEvents?: boolean;
    },
  ) => Promise<TimelinePaginationBridgeResult>;
  paginateForward: (
    clientId: string,
    roomId: string,
    options: {
      requestId: string;
      reason: TimelinePaginationReason;
      limit: number;
      scope?: TimelineScope;
      generation?: number;
      includeStateEvents?: boolean;
    },
  ) => Promise<TimelinePaginationBridgeResult>;
  waitForRoomPrependDrain: (timelineKey: string) => Promise<void>;
  hasPendingRoomHistory: (timelineKey: string) => boolean;
  waitForWarmRefresh?: (timelineKey: string) => Promise<TimelineOpenOutcome>;
  scheduleMinimumVisibleSkeletonRemoval: (
    clientId: string,
    roomId: string,
    rangeId: string,
  ) => void;
}

export function createTimelinePaginationActions(options: TimelinePaginationActionsOptions) {
  const paginateBackward = async (
    clientId: string,
    roomId: string,
    actionOptions?: {
      reason?: TimelinePaginationReason;
      minSkeletonHeightPx?: number;
      includeStateEvents?: boolean;
    },
  ): Promise<boolean> => {
    const key = options.timelineRoomKey(clientId, roomId);
    let timeline = options.getTimeline(key);
    if (!timeline) return false;
    if (timeline.lifecycle === "warm-refreshing") {
      if (!options.waitForWarmRefresh) return false;
      const outcome = await options.waitForWarmRefresh(key);
      if (outcome !== "opened") return false;
      timeline = options.getTimeline(key);
      if (!timeline || timeline.mode.kind !== "live") return false;
    }
    if (!timeline || timeline.lifecycle !== "ready" || timeline.openError) return false;
    const loaded = serveBeforeFromLoadedTimelineItems(
      timeline,
      TIMELINE_HISTORY_PREPEND_COMMIT.maxItems,
    );
    if (timeline.hitStart && timeline.window.beforeCache.length === 0 && !loaded) return false;
    const reason = actionOptions?.reason ?? "Wheel";

    const cachedCursor = timeline.window.activeItems[0]
      ? timelineItemId(timeline.window.activeItems[0])
      : null;
    const cached = serveBeforeFromTimelineCache(
      timeline.window,
      cachedCursor,
      TIMELINE_HISTORY_PREPEND_COMMIT.maxItems,
    );
    if (cached) {
      options.setTimelineState((state) => {
        const current = state.timelines[key];
        if (!current || current.mode !== timeline.mode || current.generation !== timeline.generation) return state;
        const boundary = timelineBoundaryFlagsFromWindow(cached.state, current.items);
        const hasPending = options.hasPendingRoomHistory(key);
        return {
          timelines: {
            ...state.timelines,
            [key]: {
              ...current,
              hitStart: hasPending ? false : boundary.hitStart,
              hitEnd: hasPending ? false : boundary.hitEnd,
              window: cached.state,
            },
          },
        };
      });
      return true;
    }

    if (loaded) {
      options.setTimelineState((state) => {
        const current = state.timelines[key];
        if (!current || current.mode !== timeline.mode || current.generation !== timeline.generation) return state;
        const boundary = timelineBoundaryFlagsFromWindow(loaded.state, current.items);
        const hasPending = options.hasPendingRoomHistory(key);
        return {
          timelines: {
            ...state.timelines,
            [key]: {
              ...current,
              hitStart: hasPending ? false : boundary.hitStart,
              hitEnd: hasPending ? false : boundary.hitEnd,
              window: loaded.state,
            },
          },
        };
      });
      return true;
    }

    if (timeline.window.loadingBefore) return false;

    const beforeItemCount = timeline.items.length;
    const beforeFirstItemId = timeline.items[0] ? timelineItemId(timeline.items[0]) : null;
    const beforeLastItemId = timeline.items.at(-1) ? timelineItemId(timeline.items.at(-1)!) : null;
    const beforeActiveCount = timeline.window.activeItems.length;
    const beforeActiveFirstId = timeline.window.activeItems[0]
      ? timelineItemId(timeline.window.activeItems[0])
      : null;

    const requestId = options.nextRequestId("backward");
    const skeleton = insertPaginationSkeletonRange({
      timelineKey: key,
      timeline,
      direction: "before",
      reason,
      requestId,
      minEstimatedHeightPx: actionOptions?.minSkeletonHeightPx,
    });

    options.setTimelineState((state) => ({
      timelines: {
        ...state.timelines,
        [key]: {
          ...timeline,
          window: syncTimelineWindowMeta(skeleton.window, { loadingBefore: true }),
        },
      },
    }));

    try {
      const result = await options.paginateBackward(clientId, roomId, {
        ...roomPageLease(timeline),
        requestId,
        reason,
        limit: TIMELINE_INTERACTIVE_PAGE_SIZE,
        ...(actionOptions?.includeStateEvents !== undefined
          ? { includeStateEvents: actionOptions.includeStateEvents }
          : {}),
      });
      validateRoomPage(result, clientId, roomId, timeline.generation);
      await options.waitForRoomPrependDrain(key);
      const clearDelay = skeleton.autoClear
        ? minimumVisibleSkeletonDelay(options.getTimeline(key)?.window, skeleton.rangeId)
        : null;
      options.setTimelineState((state) => {
        const current = state.timelines[key];
        if (!current || current.mode !== timeline.mode || current.generation !== timeline.generation) return state;
        const window = syncTimelineWindowMeta(
          current.window,
          {
            hitStart: result.hitBoundary,
            loadingBefore: false,
          },
        );
        const boundary = timelineBoundaryFlagsFromWindow(window, current.items);
        const hitStart = options.hasPendingRoomHistory(key) ? false : boundary.hitStart;
        return {
          timelines: {
            ...state.timelines,
            [key]: {
              ...current,
              hitStart,
              window,
            },
          },
        };
      });
      if (clearDelay !== null && skeleton.rangeId) {
        options.scheduleMinimumVisibleSkeletonRemoval(clientId, roomId, skeleton.rangeId);
      }
      const current = options.getTimeline(key);
      if (!current || current.mode !== timeline.mode || current.generation !== timeline.generation) {
        return false;
      }
      if (result.hitBoundary || result.scanBudgetExhausted === true) {
        return false;
      }
      const afterFirstItemId = current.items[0] ? timelineItemId(current.items[0]) : null;
      const afterLastItemId = current.items.at(-1) ? timelineItemId(current.items.at(-1)!) : null;
      const afterActiveFirstId = current.window.activeItems[0]
        ? timelineItemId(current.window.activeItems[0])
        : null;
      const backendCountIncreased =
        typeof result.itemCountBefore === "number"
        && typeof result.itemCountAfter === "number"
        && result.itemCountAfter > result.itemCountBefore;
      return (
        current.items.length > beforeItemCount
        || afterFirstItemId !== beforeFirstItemId
        || afterLastItemId !== beforeLastItemId
        || current.window.activeItems.length > beforeActiveCount
        || afterActiveFirstId !== beforeActiveFirstId
        || backendCountIncreased
        || options.hasPendingRoomHistory(key)
        || current.window.beforeCache.length > 0
      );
    } catch (error) {
      console.error("Failed to paginate:", error);
      const clearDelay = skeleton.autoClear
        ? minimumVisibleSkeletonDelay(options.getTimeline(key)?.window, skeleton.rangeId)
        : null;
      options.setTimelineState((state) => {
        const current = state.timelines[key];
        if (!current || current.mode !== timeline.mode || current.generation !== timeline.generation) return state;
        return {
          timelines: {
            ...state.timelines,
            [key]: {
              ...current,
              window: syncTimelineWindowMeta(
                current.window,
                { loadingBefore: false },
              ),
            },
          },
        };
      });
      if (clearDelay !== null && skeleton.rangeId) {
        options.scheduleMinimumVisibleSkeletonRemoval(clientId, roomId, skeleton.rangeId);
      }
      return false;
    }
  };

  const paginateForward = async (
    clientId: string,
    roomId: string,
    actionOptions?: {
      reason?: TimelinePaginationReason;
      minSkeletonHeightPx?: number;
      includeStateEvents?: boolean;
    },
  ): Promise<boolean> => {
    const key = options.timelineRoomKey(clientId, roomId);
    let timeline = options.getTimeline(key);
    if (!timeline) return false;
    if (timeline.lifecycle === "warm-refreshing") {
      if (!options.waitForWarmRefresh) return false;
      const outcome = await options.waitForWarmRefresh(key);
      if (outcome !== "opened") return false;
      timeline = options.getTimeline(key);
      if (!timeline || timeline.mode.kind !== "live") return false;
    }
    if (!timeline || timeline.lifecycle !== "ready" || timeline.openError) return false;
    const loaded = serveAfterFromLoadedTimelineItems(
      timeline,
      TIMELINE_INTERACTIVE_PAGE_SIZE,
    );
    if (timeline.hitEnd && timeline.window.afterCache.length === 0 && !loaded) return false;
    const reason = actionOptions?.reason ?? "Wheel";

    const cachedCursor = timeline.window.activeItems.at(-1)
      ? timelineItemId(timeline.window.activeItems.at(-1)!)
      : null;
    const cached = serveAfterFromTimelineCache(
      timeline.window,
      cachedCursor,
      TIMELINE_INTERACTIVE_PAGE_SIZE,
    );
    if (cached) {
      options.setTimelineState((state) => {
        const current = state.timelines[key];
        if (!current || current.mode !== timeline.mode || current.generation !== timeline.generation) return state;
        const window = current.mode.kind === "live"
          && cached.state.afterCache.length === 0
          && timelineWindowReachesLoadedEnd(cached.state, current.items)
          ? syncTimelineWindowMeta(cached.state, { hitEnd: true })
          : cached.state;
        const boundary = timelineBoundaryFlagsFromWindow(window, current.items);
        const hasPending = options.hasPendingRoomHistory(key);
        return {
          timelines: {
            ...state.timelines,
            [key]: {
              ...current,
              hitStart: hasPending ? false : boundary.hitStart,
              hitEnd: hasPending ? false : boundary.hitEnd,
              window,
            },
          },
        };
      });
      return true;
    }

    if (loaded) {
      options.setTimelineState((state) => {
        const current = state.timelines[key];
        if (!current || current.mode !== timeline.mode || current.generation !== timeline.generation) return state;
        const window = current.mode.kind === "live"
          && loaded.state.afterCache.length === 0
          && timelineWindowReachesLoadedEnd(loaded.state, current.items)
          ? syncTimelineWindowMeta(loaded.state, { hitEnd: true })
          : loaded.state;
        const boundary = timelineBoundaryFlagsFromWindow(window, current.items);
        const hasPending = options.hasPendingRoomHistory(key);
        return {
          timelines: {
            ...state.timelines,
            [key]: {
              ...current,
              hitStart: hasPending ? false : boundary.hitStart,
              hitEnd: hasPending ? false : boundary.hitEnd,
              window,
            },
          },
        };
      });
      return true;
    }

    if (timeline.mode.kind === "live" || timeline.window.loadingAfter) return false;

    const beforeItemCount = timeline.items.length;
    const beforeFirstItemId = timeline.items[0] ? timelineItemId(timeline.items[0]) : null;
    const beforeLastItemId = timeline.items.at(-1) ? timelineItemId(timeline.items.at(-1)!) : null;
    const beforeActiveCount = timeline.window.activeItems.length;
    const beforeActiveLastId = timeline.window.activeItems.at(-1)
      ? timelineItemId(timeline.window.activeItems.at(-1)!)
      : null;

    const requestId = options.nextRequestId("forward");
    const skeleton = insertPaginationSkeletonRange({
      timelineKey: key,
      timeline,
      direction: "after",
      reason,
      requestId,
      minEstimatedHeightPx: actionOptions?.minSkeletonHeightPx,
    });

    options.setTimelineState((state) => ({
      timelines: {
        ...state.timelines,
        [key]: {
          ...timeline,
          window: syncTimelineWindowMeta(skeleton.window, { loadingAfter: true }),
        },
      },
    }));

    try {
      const result = await options.paginateForward(clientId, roomId, {
        ...roomPageLease(timeline),
        requestId,
        reason,
        limit: TIMELINE_INTERACTIVE_PAGE_SIZE,
        ...(actionOptions?.includeStateEvents !== undefined
          ? { includeStateEvents: actionOptions.includeStateEvents }
          : {}),
      });
      validateRoomPage(result, clientId, roomId, timeline.generation);
      const clearDelay = skeleton.autoClear
        ? minimumVisibleSkeletonDelay(options.getTimeline(key)?.window, skeleton.rangeId)
        : null;
      options.setTimelineState((state) => {
        const current = state.timelines[key];
        if (!current || current.mode !== timeline.mode || current.generation !== timeline.generation) return state;
        const window = syncTimelineWindowMeta(
          current.window,
          {
            hitEnd: result.hitBoundary,
            loadingAfter: false,
          },
        );
        const boundary = timelineBoundaryFlagsFromWindow(window, current.items);
        const hitEnd = options.hasPendingRoomHistory(key) ? false : boundary.hitEnd;
        return {
          timelines: {
            ...state.timelines,
            [key]: {
              ...current,
              hitEnd,
              window,
            },
          },
        };
      });
      if (clearDelay !== null && skeleton.rangeId) {
        options.scheduleMinimumVisibleSkeletonRemoval(clientId, roomId, skeleton.rangeId);
      }
      const current = options.getTimeline(key);
      if (!current || current.mode !== timeline.mode || current.generation !== timeline.generation) {
        return false;
      }
      if (result.hitBoundary || result.scanBudgetExhausted === true) {
        return false;
      }
      const afterFirstItemId = current.items[0] ? timelineItemId(current.items[0]) : null;
      const afterLastItemId = current.items.at(-1) ? timelineItemId(current.items.at(-1)!) : null;
      const afterActiveLastId = current.window.activeItems.at(-1)
        ? timelineItemId(current.window.activeItems.at(-1)!)
        : null;
      const backendCountIncreased =
        typeof result.itemCountBefore === "number"
        && typeof result.itemCountAfter === "number"
        && result.itemCountAfter > result.itemCountBefore;
      return (
        current.items.length > beforeItemCount
        || afterFirstItemId !== beforeFirstItemId
        || afterLastItemId !== beforeLastItemId
        || current.window.activeItems.length > beforeActiveCount
        || afterActiveLastId !== beforeActiveLastId
        || backendCountIncreased
        || options.hasPendingRoomHistory(key)
        || current.window.afterCache.length > 0
      );
    } catch (error) {
      console.error("Failed to paginate forward:", error);
      const clearDelay = skeleton.autoClear
        ? minimumVisibleSkeletonDelay(options.getTimeline(key)?.window, skeleton.rangeId)
        : null;
      options.setTimelineState((state) => {
        const current = state.timelines[key];
        if (!current || current.mode !== timeline.mode || current.generation !== timeline.generation) return state;
        return {
          timelines: {
            ...state.timelines,
            [key]: {
              ...current,
              window: syncTimelineWindowMeta(
                current.window,
                { loadingAfter: false },
              ),
            },
          },
        };
      });
      if (clearDelay !== null && skeleton.rangeId) {
        options.scheduleMinimumVisibleSkeletonRemoval(clientId, roomId, skeleton.rangeId);
      }
      return false;
    }
  };

  return {
    paginateBackward,
    paginateForward,
  };
}
