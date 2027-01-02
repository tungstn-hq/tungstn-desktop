import { createTimelineSubscriptionDelivery } from "./timeline-subscription-delivery";
import type { TimelineOpenOutcome } from "./timeline-store-lifecycle-types";
/**
 * Timeline store: per-room message history backed by matrix-sdk-ui.
 *
 * Events are stored in chronological order (oldest first, index 0).
 * Pagination policy lives in the view layer, not here.
 */

import { create } from "zustand";
import * as roomBridge from "@/core/bridge/rooms";
import type { TimelineDiff, TimelinePaginationReason } from "@/core/types";
import {
  timelineBoundaryFlagsFromWindow,
  type RoomTimeline,
} from "./timeline-room-state";
import type { PendingLocalMessagesByRoom } from "./timeline-pending-local-messages";
import { unpaginateTimelineWindow } from "./timeline-window-controller";
import { revealTimelineWindowItem } from "./timeline-window-reveal";
import {
  type TimelineSkeletonRangeDirection,
  type TimelineSkeletonRangeReason,
} from "../components/messages/skeleton-range";
import {
  createTimelineDiffActions,
  type TimelineFocusRequest,
} from "./timeline-store-diff-actions";
import { createTimelineLifecycleActions } from "./timeline-store-lifecycle-actions";
import { createTimelinePaginationActions } from "./timeline-store-pagination-actions";
import { createTimelineRetryActions } from "./timeline-store-retry-actions";
import { createTimelineSkeletonActions } from "./timeline-store-skeleton-actions";

export function timelineRoomKey(clientId: string, roomId: string): string {
  return `${clientId}:${roomId}`;
}

export type { TimelineMode } from "./timeline-room-state";

let paginationSkeletonRequestNonce = 0;

interface TimelineState {
  timelines: Record<string, RoomTimeline>;
  roomOrder: string[];
  focusRequests: Record<string, TimelineFocusRequest>;
  pendingLocalMessages: PendingLocalMessagesByRoom;
  openTimeline: (
    clientId: string,
    roomId: string,
    options?: { forceRefresh?: boolean; preserveHistory?: boolean },
  ) => Promise<TimelineOpenOutcome>;
  openTimelineAroundEvent: (clientId: string, roomId: string, eventId: string) => Promise<TimelineOpenOutcome>;
  cancelFocusedOpen: (clientId: string, roomId: string) => void;
  resyncOpenTimelines: (clientId: string) => Promise<void>;
  closeTimeline: (clientId: string, roomId: string) => Promise<void>;
  paginateBackward: (
    clientId: string,
    roomId: string,
    options?: {
      reason?: TimelinePaginationReason;
      minSkeletonHeightPx?: number;
      includeStateEvents?: boolean;
    },
  ) => Promise<boolean>;
  paginateForward: (
    clientId: string,
    roomId: string,
    options?: {
      reason?: TimelinePaginationReason;
      minSkeletonHeightPx?: number;
      includeStateEvents?: boolean;
    },
  ) => Promise<boolean>;
  unpaginateAroundScrollToken: (
    clientId: string,
    roomId: string,
    backwards: boolean,
    scrollToken: string,
  ) => void;
  revealLoadedEvent: (clientId: string, roomId: string, eventId: string) => boolean;
  showTimelineSkeletonRange: (
    clientId: string,
    roomId: string,
    direction: Exclude<TimelineSkeletonRangeDirection, "around">,
    reason: TimelineSkeletonRangeReason,
  ) => string | null;
  clearTimelineSkeletonRange: (clientId: string, roomId: string, rangeId: string) => void;
  requestEventFocus: (clientId: string, roomId: string, eventId: string, viewportOffset?: number, restoreLatest?: boolean, exact?: boolean) => void;
  clearEventFocusRequest: (clientId: string, roomId: string, nonce?: number) => void;
  applyDiffs: (clientId: string, roomId: string, diffs: TimelineDiff[], generation?: number) => void;
  applyRoomReadMarkerUpdated: (clientId: string, roomId: string, eventId: string) => void;
  retryLocalMessage: (clientId: string, roomId: string, transactionId: string) => Promise<boolean>;
  discardLocalMessage: (clientId: string, roomId: string, transactionId: string) => Promise<boolean>;
  retryFailedMessagesForOpenTimelines: () => Promise<void>;
  syncLocalMessageTimeoutsForOpenTimelines: () => void;
  redactMessage: (clientId: string, roomId: string, eventId: string) => Promise<void>;
  setRoomDomMutationPaused: (clientId: string, roomId: string, paused: boolean) => void;
  flushRoomPrependQueue: (clientId: string, roomId: string) => boolean;
  clearRoom: (clientId: string, roomId: string) => void;
  clearAll: () => void;
}

export const useTimelineStore = create<TimelineState>((set, get) => {
  let isRoomDomMutationPaused = (_timelineKey: string) => false;
  let waitForWarmRefresh = async (_timelineKey: string): Promise<TimelineOpenOutcome> => "cancelled";
  const skeletonActions = createTimelineSkeletonActions({
    timelineRoomKey,
    getTimeline: (timelineKey) => get().timelines[timelineKey],
    setTimelineState: (updater) => set((state) => updater(state)),
    isRoomDomMutationPaused: (timelineKey) => isRoomDomMutationPaused(timelineKey),
  });

  const diffActions = createTimelineDiffActions({
    timelineRoomKey,
    getPendingLocalMessages: () => get().pendingLocalMessages,
    setTimelineState: (updater) => set((state) => updater(state)),
    clearSkeletonMinimumVisibleRemovalTimer: skeletonActions.clearMinimumVisibleRemovalTimer,
  });
  isRoomDomMutationPaused = diffActions.isRoomDomMutationPaused;

  const paginationActions = createTimelinePaginationActions({
    timelineRoomKey,
    getTimeline: (timelineKey) => get().timelines[timelineKey],
    setTimelineState: (updater) => set((state) => updater(state)),
    nextRequestId: (direction) => {
      paginationSkeletonRequestNonce += 1;
      return `${direction}-${Date.now()}-${paginationSkeletonRequestNonce}`;
    },
    paginateBackward: (...args) => roomBridge.paginateBackward(...args),
    paginateForward: (...args) => roomBridge.paginateForward(...args),
    waitForRoomPrependDrain: diffActions.waitForRoomPrependDrain,
    hasPendingRoomHistory: diffActions.hasPendingRoomHistory,
    waitForWarmRefresh: (timelineKey) => waitForWarmRefresh(timelineKey),
    scheduleMinimumVisibleSkeletonRemoval: skeletonActions.scheduleMinimumVisibleSkeletonRemoval,
  });

  const retryActions = createTimelineRetryActions({
    timelineRoomKey,
    getTimeline: (timelineKey) => get().timelines[timelineKey],
    getTimelines: () => get().timelines,
    getPendingLocalMessages: () => get().pendingLocalMessages,
    setTimelineState: (updater) => set((state) => updater(state)),
    retryLocalMessage: (...args) => roomBridge.retryLocalMessage(...args),
    discardLocalMessage: (...args) => roomBridge.discardLocalMessage(...args),
  });

  const delivery = createTimelineSubscriptionDelivery({
    getTimeline: (clientId, roomId) => get().timelines[timelineRoomKey(clientId, roomId)],
    apply: diffActions.applyDiffs,
  });
  const lifecycleActions = createTimelineLifecycleActions({
    onTimelineInstalled: (clientId, roomId, generation) => {
      diffActions.clearRoomQueues(timelineRoomKey(clientId, roomId));
      delivery.installed(clientId, roomId, generation);
    },
    timelineRoomKey,
    getTimelines: () => get().timelines,
    getPendingLocalMessages: () => get().pendingLocalMessages,
    setTimelineState: (updater) => set((state) => updater(state)),
    openRoomTimeline: (...args) => roomBridge.openRoomTimeline(...args),
    openRoomTimelineAroundEvent: (...args) => roomBridge.openRoomTimelineAroundEvent(...args),
    closeRoomTimeline: (...args) => roomBridge.closeRoomTimeline(...args),
    unsubscribe: (...args) => roomBridge.unsubscribe(...args),
    touchActiveRoomSubscription: (...args) =>
      roomBridge.touchActiveRoomSubscription?.(...args) ?? Promise.resolve(),
    clearRoomQueues: diffActions.clearRoomQueues,
    clearSkeletonRoomTimers: skeletonActions.clearRoomTimers,
    clearRetryRoomTimers: retryActions.clearRoomRetryTimers,
    clearAllQueues: diffActions.clearAllQueues,
    clearAllSkeletonTimers: skeletonActions.clearAllTimers,
    clearAllRetryTimers: retryActions.clearAllRetryTimers,
    resetPaginationSkeletonRequests: () => {
      paginationSkeletonRequestNonce = 0;
    },
  });
  waitForWarmRefresh = lifecycleActions.waitForLiveOpen;

  return {
    timelines: {},
    roomOrder: [],
    focusRequests: {},
    pendingLocalMessages: {},

    openTimeline: async (...args) => {
      const outcome = await lifecycleActions.openTimeline(...args);
      retryActions.syncLocalMessageTimeoutsForOpenTimelines();
      return outcome;
    },

    resyncOpenTimelines: async (...args) => {
      await lifecycleActions.resyncOpenTimelines(...args);
      retryActions.syncLocalMessageTimeoutsForOpenTimelines();
    },

    openTimelineAroundEvent: async (...args) => {
      const outcome = await lifecycleActions.openTimelineAroundEvent(...args);
      retryActions.syncLocalMessageTimeoutsForOpenTimelines();
      return outcome;
    },

    closeTimeline: lifecycleActions.closeTimeline,
    cancelFocusedOpen: lifecycleActions.cancelFocusedOpen,

    paginateBackward: paginationActions.paginateBackward,

    paginateForward: async (clientId, roomId, actionOptions) => {
      const previousMode = get().timelines[timelineRoomKey(clientId, roomId)]?.mode;
      const canContinue = await paginationActions.paginateForward(clientId, roomId, actionOptions);
      const timeline = get().timelines[timelineRoomKey(clientId, roomId)];
      if (timeline?.mode === previousMode && timeline?.mode.kind === "event" && timeline.hitEnd && timeline.lifecycle === "ready") {
        await lifecycleActions.openTimeline(clientId, roomId, { preserveHistory: true });
      }
      return canContinue;
    },

    unpaginateAroundScrollToken: (clientId, roomId, backwards, scrollToken) => {
      const key = timelineRoomKey(clientId, roomId);
      set((state) => {
        const current = state.timelines[key];
        if (!current) return state;
        const window = unpaginateTimelineWindow(current.window, backwards, scrollToken);
        if (window === current.window) return state;
        const boundary = timelineBoundaryFlagsFromWindow(window, current.items);
        return {
          timelines: {
            ...state.timelines,
            [key]: {
              ...current,
              ...boundary,
              window,
            },
          },
        };
      });
    },

    revealLoadedEvent: (clientId, roomId, eventId) => {
      const key = timelineRoomKey(clientId, roomId);
      if (isRoomDomMutationPaused(key)) return false;
      let found = false;
      set((state) => {
        const current = state.timelines[key];
        if (!current || current.lifecycle !== "ready") return state;
        const window = revealTimelineWindowItem(current.window, current.items, eventId);
        if (!window) return state;
        found = true;
        if (window === current.window) return state;
        const boundary = timelineBoundaryFlagsFromWindow(window, current.items);
        return {
          timelines: {
            ...state.timelines,
            [key]: {
              ...current,
              ...boundary,
              window,
            },
          },
        };
      });
      if (found) lifecycleActions.invalidateTimelineOpen(clientId, roomId);
      return found;
    },

    showTimelineSkeletonRange: skeletonActions.showTimelineSkeletonRange,

    clearTimelineSkeletonRange: skeletonActions.clearTimelineSkeletonRange,

    setRoomDomMutationPaused: (clientId, roomId, paused) => {
      diffActions.setRoomDomMutationPaused(clientId, roomId, paused);
      const key = timelineRoomKey(clientId, roomId);
      set((state) => {
        const timeline = state.timelines[key];
        if (!timeline || Boolean(timeline.domMutationPaused) === paused) return state;
        return { timelines: { ...state.timelines, [key]: { ...timeline, domMutationPaused: paused } } };
      });
    },

    flushRoomPrependQueue: diffActions.flushRoomPrependQueue,

    requestEventFocus: diffActions.requestEventFocus,

    clearEventFocusRequest: diffActions.clearEventFocusRequest,

    applyDiffs: (...args) => {
      delivery.receive(...args);
      retryActions.syncLocalMessageTimeoutsForOpenTimelines();
    },

    applyRoomReadMarkerUpdated: (clientId, roomId, eventId) => {
      const key = timelineRoomKey(clientId, roomId);
      set((state) => {
        const timeline = state.timelines[key];
        if (!timeline || timeline.fullyReadEventId === eventId) return state;
        return {
          timelines: {
            ...state.timelines,
            [key]: {
              ...timeline,
              fullyReadEventId: eventId,
            },
          },
        };
      });
    },

    retryLocalMessage: retryActions.retryLocalMessage,

    discardLocalMessage: retryActions.discardLocalMessage,

    retryFailedMessagesForOpenTimelines: retryActions.retryFailedMessagesForOpenTimelines,

    syncLocalMessageTimeoutsForOpenTimelines: retryActions.syncLocalMessageTimeoutsForOpenTimelines,

    redactMessage: async (clientId, roomId, eventId) => {
      await roomBridge.redactEvent(clientId, roomId, eventId);
    },

    clearRoom: (clientId, roomId) => { delivery.clear(clientId, roomId); lifecycleActions.clearRoom(clientId, roomId); },

    clearAll: () => { delivery.clearAll(); lifecycleActions.clearAll(); },
  };
});
