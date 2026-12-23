import type { TimelineDiff, TimelineItemData } from "@/core/types";
import { eventItems, timelineItemId } from "@/features/timeline/model/timeline-normalize";
import {
  applyTimelineDiffBatch,
} from "./timeline-state-ops";
import {
  findMinimumVisiblePrependSkeletonRange,
  minimumVisibleSkeletonRangeDelay,
  TIMELINE_INTERACTIVE_PAGE_SIZE,
} from "./timeline-skeleton-ranges";
import { durableWindowPreservation } from "./timeline-window-preservation";
import type { RoomTimeline } from "./timeline-room-state";
import {
  buildDurableTimelineItemsChange,
  buildFrontPaginationTimelineItemsChange,
  buildTimelineItemsChange,
  prependTimelineItems,
  snapshotRoomEventIndex,
  snapshotRoomItemIndex,
} from "./timeline-store-items";
import { stageHistoricalPrependSkeletonResolution } from "./timeline-store-diffs";
import {
  filterFocusedTimelineItems,
  mergePendingLocalMessagesIntoLiveItems,
  type PendingLocalMessagesByRoom,
  setPendingLocalMessagesForRoom,
  updatePendingLocalMessagesForLiveDiff,
  updatePendingLocalMessagesForItems,
} from "./timeline-pending-local-messages";
import { TIMELINE_HISTORY_PREPEND_COMMIT } from "./timeline-presentation-policy";

const PREPEND_DRAIN_TIMEOUT_MS = 1500;

export interface TimelineFocusRequest {
  viewportOffset?: number;
  restoreLatest?: boolean;
  exact?: boolean;
  eventId: string;
  nonce: number;
}

interface TimelineDiffActionsState {
  timelines: Record<string, RoomTimeline>;
  focusRequests: Record<string, TimelineFocusRequest>;
  pendingLocalMessages: PendingLocalMessagesByRoom;
}

type TimelineDiffActionsSet = (
  updater: (
    state: TimelineDiffActionsState,
  ) => TimelineDiffActionsState | Partial<TimelineDiffActionsState>,
) => void;

interface TimelineDiffActionsOptions {
  timelineRoomKey: (clientId: string, roomId: string) => string;
  getPendingLocalMessages: () => PendingLocalMessagesByRoom;
  setTimelineState: TimelineDiffActionsSet;
  clearSkeletonMinimumVisibleRemovalTimer: (timelineKey: string, rangeId: string) => void;
}

type MinimumVisiblePrependSkeletonRange = NonNullable<ReturnType<typeof findMinimumVisiblePrependSkeletonRange>>;

function snapshotEvents(items: TimelineItemData[]) {
  return new Map(eventItems(items).map((event) => [event.timeline_item_id, event]));
}

function snapshotItems(items: TimelineItemData[]) {
  return new Map(items.map((item) => [timelineItemId(item), item]));
}

export function createTimelineDiffActions(options: TimelineDiffActionsOptions) {
  const queuedPrepends = new Map<string, TimelineItemData[]>();
  const prependTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const domMutationPausedRooms = new Set<string>();
  const queuedTimelineDiffs = new Map<string, TimelineDiff[]>();
  const skeletonMinimumVisibleDiffTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const drainWaiters = new Map<string, Set<() => void>>();
  let focusRequestNonce = 0;

  const hasPendingRoomHistory = (roomId: string): boolean => (
    (queuedPrepends.get(roomId)?.length ?? 0) > 0
    || prependTimers.has(roomId)
    || (queuedTimelineDiffs.get(roomId)?.length ?? 0) > 0
    || skeletonMinimumVisibleDiffTimers.has(roomId)
  );

  const hasPendingRoomPrependDrain = (roomId: string): boolean => {
    if (domMutationPausedRooms.has(roomId)) return false;
    return hasPendingRoomHistory(roomId);
  };

  const notifyDrainWaitersIfSettled = (roomId: string): void => {
    if (hasPendingRoomPrependDrain(roomId)) return;
    const waiters = drainWaiters.get(roomId);
    if (!waiters) return;
    drainWaiters.delete(roomId);
    for (const wake of waiters) wake();
  };

  const clearQueuedPrepends = (roomId: string): void => {
    queuedPrepends.delete(roomId);
    const timer = prependTimers.get(roomId);
    if (timer) {
      clearTimeout(timer);
      prependTimers.delete(roomId);
    }
  };

  const waitForRoomPrependDrain = async (roomId: string): Promise<void> => {
    if (!hasPendingRoomPrependDrain(roomId)) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      let timeoutId: ReturnType<typeof setTimeout> | null = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timeoutId !== null) clearTimeout(timeoutId);
        const waiters = drainWaiters.get(roomId);
        waiters?.delete(finish);
        if (waiters && waiters.size === 0) drainWaiters.delete(roomId);
        resolve();
      };
      const waiters = drainWaiters.get(roomId) ?? new Set<() => void>();
      waiters.add(finish);
      drainWaiters.set(roomId, waiters);
      timeoutId = setTimeout(finish, PREPEND_DRAIN_TIMEOUT_MS);
    });
  };

  const scheduleQueuedPrependDrain = (roomId: string) => {
    if (
      prependTimers.has(roomId)
      || domMutationPausedRooms.has(roomId)
      || (queuedPrepends.get(roomId)?.length ?? 0) === 0
    ) {
      return;
    }

    const drain = () => {
      prependTimers.delete(roomId);
      if (domMutationPausedRooms.has(roomId)) {
        notifyDrainWaitersIfSettled(roomId);
        return;
      }

      const queued = queuedPrepends.get(roomId);
      if (!queued || queued.length === 0) {
        queuedPrepends.delete(roomId);
        notifyDrainWaitersIfSettled(roomId);
        return;
      }

      const start = Math.max(0, queued.length - TIMELINE_HISTORY_PREPEND_COMMIT.maxItems);
      const chunk = queued.splice(start);
      if (queued.length === 0) {
        queuedPrepends.delete(roomId);
      }

      options.setTimelineState((state) => {
        const current = state.timelines[roomId];
        if (!current) return state;
        const { items, events, window, hitStart, hitEnd } = prependTimelineItems(roomId, current, chunk, true);
        const sourceItems = current.sourceItems ? [...chunk, ...current.sourceItems] : items;
        const pendingHistory = hasPendingRoomHistory(roomId);
        return {
          timelines: {
            ...state.timelines,
            [roomId]: {
              ...current,
              sourceItems,
              items,
              events,
              window,
              hitStart: pendingHistory ? false : hitStart,
              hitEnd,
            },
          },
        };
      });

      if (queued.length > 0) {
        if (domMutationPausedRooms.has(roomId)) {
          notifyDrainWaitersIfSettled(roomId);
          return;
        }
        prependTimers.set(roomId, setTimeout(drain, TIMELINE_HISTORY_PREPEND_COMMIT.intervalMs));
      } else {
        notifyDrainWaitersIfSettled(roomId);
      }
    };

    prependTimers.set(roomId, setTimeout(drain, TIMELINE_HISTORY_PREPEND_COMMIT.intervalMs));
  };

  const releaseMinimumVisibleQueuedDiffs = (clientId: string, roomId: string) => {
    const key = options.timelineRoomKey(clientId, roomId);
    skeletonMinimumVisibleDiffTimers.delete(key);
    if (domMutationPausedRooms.has(key)) {
      notifyDrainWaitersIfSettled(key);
      return;
    }

    const queued = queuedTimelineDiffs.get(key);
    if (!queued || queued.length === 0) {
      queuedTimelineDiffs.delete(key);
      notifyDrainWaitersIfSettled(key);
      return;
    }

    queuedTimelineDiffs.delete(key);
    applyDiffs(clientId, roomId, queued);
    scheduleQueuedPrependDrain(key);
    notifyDrainWaitersIfSettled(key);
  };

  const scheduleMinimumVisibleQueuedDiffRelease = (
    clientId: string,
    roomId: string,
    range: MinimumVisiblePrependSkeletonRange,
  ) => {
    const key = options.timelineRoomKey(clientId, roomId);
    options.clearSkeletonMinimumVisibleRemovalTimer(key, range.id);
    if (skeletonMinimumVisibleDiffTimers.has(key)) return;

    const delay = minimumVisibleSkeletonRangeDelay(range);
    if (delay === 0) {
      releaseMinimumVisibleQueuedDiffs(clientId, roomId);
      return;
    }

    skeletonMinimumVisibleDiffTimers.set(
      key,
      setTimeout(() => releaseMinimumVisibleQueuedDiffs(clientId, roomId), delay),
    );
  };

  const setRoomDomMutationPaused = (clientId: string, roomId: string, paused: boolean) => {
    const key = options.timelineRoomKey(clientId, roomId);
    if (paused) {
      domMutationPausedRooms.add(key);
      const timer = prependTimers.get(key);
      if (timer) {
        clearTimeout(timer);
        prependTimers.delete(key);
      }
      notifyDrainWaitersIfSettled(key);
      return;
    }

    domMutationPausedRooms.delete(key);
    const queued = queuedTimelineDiffs.get(key);
    if (queued && queued.length > 0) {
      const minimumVisibleTimer = skeletonMinimumVisibleDiffTimers.get(key);
      if (minimumVisibleTimer) {
        clearTimeout(minimumVisibleTimer);
        skeletonMinimumVisibleDiffTimers.delete(key);
      }
      queuedTimelineDiffs.delete(key);
      applyDiffs(clientId, roomId, queued);
    }
    scheduleQueuedPrependDrain(key);
    notifyDrainWaitersIfSettled(key);
  };

  const flushRoomPrependQueue = (clientId: string, roomId: string): boolean => {
    const key = options.timelineRoomKey(clientId, roomId);
    const queued = queuedPrepends.get(key);
    if (!queued || queued.length === 0) return false;

    queuedPrepends.delete(key);
    const timer = prependTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      prependTimers.delete(key);
    }

    options.setTimelineState((state) => {
      const current = state.timelines[key];
      if (!current) return state;
      const { items, events, window, hitStart, hitEnd } = prependTimelineItems(key, current, queued, true);
      const sourceItems = current.sourceItems ? [...queued, ...current.sourceItems] : items;
      const pendingHistory = hasPendingRoomHistory(key);
      return {
        timelines: {
          ...state.timelines,
          [key]: {
            ...current,
            sourceItems,
            items,
            events,
            window,
            hitStart: pendingHistory ? false : hitStart,
            hitEnd,
          },
        },
      };
    });
    notifyDrainWaitersIfSettled(key);
    return true;
  };

  const requestEventFocus = (clientId: string, roomId: string, eventId: string, viewportOffset?: number, restoreLatest?: boolean, exact?: boolean) => {
    const key = options.timelineRoomKey(clientId, roomId);
    const nonce = ++focusRequestNonce;
    options.setTimelineState((state) => ({
      focusRequests: {
        ...state.focusRequests,
        [key]: { eventId, nonce, viewportOffset, restoreLatest, exact },
      },
    }));
  };

  const clearEventFocusRequest = (clientId: string, roomId: string, nonce?: number) => {
    const key = options.timelineRoomKey(clientId, roomId);
    options.setTimelineState((state) => {
      const current = state.focusRequests[key];
      if (!current) return state;
      if (nonce !== undefined && current.nonce !== nonce) return state;
      const { [key]: _removed, ...focusRequests } = state.focusRequests;
      return { focusRequests };
    });
  };

  const applyDiffs = (clientId: string, roomId: string, diffs: TimelineDiff[]) => {
    const key = options.timelineRoomKey(clientId, roomId);
    if (domMutationPausedRooms.has(key)) {
      const queued = queuedTimelineDiffs.get(key) ?? [];
      queued.push(...diffs);
      queuedTimelineDiffs.set(key, queued);
      options.setTimelineState((state) => {
        const timeline = state.timelines[key];
        if (!timeline) return state;
        const previousEventsById = snapshotRoomEventIndex(key, timeline.events);
        const previousItemsById = snapshotRoomItemIndex(key, timeline.items);
        const window = stageHistoricalPrependSkeletonResolution({
          roomId: key,
          timeline,
          diffs,
          previousItemsById,
          previousEventsById,
        });
        if (!window) return state;
        return {
          timelines: {
            ...state.timelines,
            [key]: { ...timeline, window },
          },
        };
      });
      return;
    }

    options.setTimelineState((state) => {
      const timeline = state.timelines[key];
      if (!timeline) return state;

      const sourceItemsBefore = timeline.sourceItems ?? timeline.items;
      const previousEventsById = snapshotEvents(sourceItemsBefore);
      const previousItemsById = snapshotItems(sourceItemsBefore);

      if (skeletonMinimumVisibleDiffTimers.has(key)) {
        const queued = queuedTimelineDiffs.get(key) ?? [];
        queued.push(...diffs);
        queuedTimelineDiffs.set(key, queued);
        return state;
      }

      const minimumVisibleRange = findMinimumVisiblePrependSkeletonRange(timeline.window);
      if (minimumVisibleRange) {
        const window = stageHistoricalPrependSkeletonResolution({
          roomId: key,
          timeline,
          diffs,
          previousItemsById,
          previousEventsById,
        });
        if (window) {
          const queued = queuedTimelineDiffs.get(key) ?? [];
          queued.push(...diffs);
          queuedTimelineDiffs.set(key, queued);
          scheduleMinimumVisibleQueuedDiffRelease(clientId, roomId, minimumVisibleRange);
          return {
            timelines: {
              ...state.timelines,
              [key]: {
                ...timeline,
                window: {
                  ...window,
                  mutationMode: "skeleton-resolving",
                },
              },
            },
          };
        }
      }

      const sourceItems = applyTimelineDiffBatch({
        roomId: key,
        diffs,
        items: sourceItemsBefore,
        previousItemsById,
        previousEventsById,
        prependChunkSize: TIMELINE_HISTORY_PREPEND_COMMIT.maxItems,
        clearQueuedPrepends,
        queuePrepend: (targetRoomId, older) => {
          if (older.length === 0) return;
          const existing = queuedPrepends.get(targetRoomId) ?? [];
          existing.push(...older);
          queuedPrepends.set(targetRoomId, existing);
          scheduleQueuedPrependDrain(targetRoomId);
        },
      });
      const currentPending = state.pendingLocalMessages[key]
        ?? options.getPendingLocalMessages()[key];
      const roomPending = timeline.mode.kind === "live"
        ? updatePendingLocalMessagesForLiveDiff(
          currentPending,
          sourceItemsBefore,
          sourceItems,
        )
        : updatePendingLocalMessagesForItems(currentPending, sourceItems);
      const items = timeline.mode.kind === "live"
        ? mergePendingLocalMessagesIntoLiveItems(sourceItems, roomPending)
        : filterFocusedTimelineItems(sourceItems, timeline.mode.eventId);
      const durablePreservation = durableWindowPreservation(
        timeline,
        items,
        diffs,
        { minimumFrontInsertedItems: TIMELINE_INTERACTIVE_PAGE_SIZE },
      );
      const updated = durablePreservation === "front-prepend"
        ? buildFrontPaginationTimelineItemsChange(key, timeline, items)
        : durablePreservation !== "none"
          ? buildDurableTimelineItemsChange(
            key,
            timeline,
            items,
            { preserveMissingWindowItems: durablePreservation === "preserve-missing" },
          )
          : buildTimelineItemsChange(key, timeline, items);
      const pendingHistory = hasPendingRoomHistory(key);
      return {
        pendingLocalMessages: setPendingLocalMessagesForRoom(
          state.pendingLocalMessages,
          key,
          roomPending,
        ),
        timelines: {
          ...state.timelines,
          [key]: {
            ...timeline,
            sourceItems,
            ...updated,
            hitStart: pendingHistory ? false : updated.hitStart,
          },
        },
      };
    });
    notifyDrainWaitersIfSettled(key);
  };

  const clearRoomQueues = (timelineKey: string): void => {
    clearQueuedPrepends(timelineKey);
    queuedTimelineDiffs.delete(timelineKey);
    domMutationPausedRooms.delete(timelineKey);
    const diffTimer = skeletonMinimumVisibleDiffTimers.get(timelineKey);
    if (diffTimer) {
      clearTimeout(diffTimer);
      skeletonMinimumVisibleDiffTimers.delete(timelineKey);
    }
    notifyDrainWaitersIfSettled(timelineKey);
  };

  const clearAllQueues = (): void => {
    focusRequestNonce = 0;
    for (const timer of prependTimers.values()) clearTimeout(timer);
    prependTimers.clear();
    for (const timer of skeletonMinimumVisibleDiffTimers.values()) clearTimeout(timer);
    skeletonMinimumVisibleDiffTimers.clear();
    queuedPrepends.clear();
    queuedTimelineDiffs.clear();
    domMutationPausedRooms.clear();
    for (const waiters of drainWaiters.values()) {
      for (const wake of waiters) wake();
    }
    drainWaiters.clear();
  };

  return {
    applyDiffs,
    clearAllQueues,
    clearEventFocusRequest,
    clearRoomQueues,
    flushRoomPrependQueue,
    hasPendingRoomHistory,
    isRoomDomMutationPaused: (timelineKey: string) => domMutationPausedRooms.has(timelineKey),
    requestEventFocus,
    setRoomDomMutationPaused,
    waitForRoomPrependDrain,
  };
}
