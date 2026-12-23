import type {
  TimelineSkeletonRangeDirection,
  TimelineSkeletonRangeReason,
} from "../components/messages/skeleton-range";
import type { RoomTimeline } from "./timeline-room-state";
import {
  createVisibleTimelineSkeletonRange,
  minimumVisibleSkeletonDelay,
  skeletonTimerKey,
} from "./timeline-skeleton-ranges";
import {
  insertTimelineSkeletonRange,
  removeTimelineSkeletonRange,
} from "./timeline-window-controller";

const DOM_MUTATION_PAUSE_RETRY_INTERVAL_MS = 32;

interface TimelineSkeletonActionsState {
  timelines: Record<string, RoomTimeline>;
}

type TimelineSkeletonSet = (
  updater: (
    state: TimelineSkeletonActionsState,
  ) => TimelineSkeletonActionsState | Partial<TimelineSkeletonActionsState>,
) => void;

interface TimelineSkeletonActionsOptions {
  timelineRoomKey: (clientId: string, roomId: string) => string;
  getTimeline: (timelineKey: string) => RoomTimeline | undefined;
  setTimelineState: TimelineSkeletonSet;
  isRoomDomMutationPaused: (timelineKey: string) => boolean;
}

export function createTimelineSkeletonActions(options: TimelineSkeletonActionsOptions) {
  const minimumVisibleRemovalTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const clearMinimumVisibleRemovalTimer = (timelineKey: string, rangeId: string): void => {
    const key = skeletonTimerKey(timelineKey, rangeId);
    const timer = minimumVisibleRemovalTimers.get(key);
    if (!timer) return;
    clearTimeout(timer);
    minimumVisibleRemovalTimers.delete(key);
  };

  const clearRoomTimers = (timelineKey: string): void => {
    const prefix = `${timelineKey}:`;
    for (const [key, timer] of minimumVisibleRemovalTimers) {
      if (!key.startsWith(prefix)) continue;
      clearTimeout(timer);
      minimumVisibleRemovalTimers.delete(key);
    }
  };

  const showTimelineSkeletonRange = (
    clientId: string,
    roomId: string,
    direction: Exclude<TimelineSkeletonRangeDirection, "around">,
    reason: TimelineSkeletonRangeReason,
  ): string | null => {
    const key = options.timelineRoomKey(clientId, roomId);
    const timeline = options.getTimeline(key);
    if (!timeline) return null;
    if (direction === "before" && timeline.hitStart) return null;
    if (direction === "after" && timeline.hitEnd) return null;

    const { rangeId, range, placement } = createVisibleTimelineSkeletonRange({
      timelineKey: key,
      window: timeline.window,
      direction,
      reason,
    });
    if (timeline.window.skeletonRanges.has(rangeId)) return rangeId;

    options.setTimelineState((state) => {
      const current = state.timelines[key];
      if (!current || current.window.skeletonRanges.has(rangeId)) return state;
      const window = {
        ...insertTimelineSkeletonRange(current.window, range, placement),
        mutationMode: "scrollbar-held" as const,
      };
      return {
        timelines: {
          ...state.timelines,
          [key]: { ...current, window },
        },
      };
    });

    return rangeId;
  };

  const clearTimelineSkeletonRange = (clientId: string, roomId: string, rangeId: string): void => {
    const key = options.timelineRoomKey(clientId, roomId);
    clearMinimumVisibleRemovalTimer(key, rangeId);
    options.setTimelineState((state) => {
      const current = state.timelines[key];
      if (!current || !current.window.skeletonRanges.has(rangeId)) return state;
      const withoutRange = removeTimelineSkeletonRange(current.window, rangeId);
      const window = {
        ...withoutRange,
        mutationMode: withoutRange.skeletonRanges.size === 0 ? "normal" as const : withoutRange.mutationMode,
      };
      return {
        timelines: {
          ...state.timelines,
          [key]: { ...current, window },
        },
      };
    });
  };

  const scheduleMinimumVisibleSkeletonRemoval = (
    clientId: string,
    roomId: string,
    rangeId: string,
  ): void => {
    const key = options.timelineRoomKey(clientId, roomId);
    const timerKey = skeletonTimerKey(key, rangeId);
    if (minimumVisibleRemovalTimers.has(timerKey)) return;

    const delay = minimumVisibleSkeletonDelay(options.getTimeline(key)?.window, rangeId);
    if (delay === null) return;

    const remove = () => {
      minimumVisibleRemovalTimers.delete(timerKey);
      if (options.isRoomDomMutationPaused(key)) {
        minimumVisibleRemovalTimers.set(
          timerKey,
          setTimeout(remove, DOM_MUTATION_PAUSE_RETRY_INTERVAL_MS),
        );
        return;
      }
      options.setTimelineState((state) => {
        const current = state.timelines[key];
        if (!current || !current.window.skeletonRanges.has(rangeId)) return state;
        const withoutRange = removeTimelineSkeletonRange(current.window, rangeId);
        return {
          timelines: {
            ...state.timelines,
            [key]: {
              ...current,
              window: {
                ...withoutRange,
                mutationMode: withoutRange.skeletonRanges.size === 0 ? "normal" : withoutRange.mutationMode,
              },
            },
          },
        };
      });
    };

    if (delay === 0) {
      remove();
      return;
    }

    minimumVisibleRemovalTimers.set(timerKey, setTimeout(remove, delay));
  };

  const clearAllTimers = (): void => {
    for (const timer of minimumVisibleRemovalTimers.values()) clearTimeout(timer);
    minimumVisibleRemovalTimers.clear();
  };

  return {
    clearAllTimers,
    clearMinimumVisibleRemovalTimer,
    clearRoomTimers,
    clearTimelineSkeletonRange,
    scheduleMinimumVisibleSkeletonRemoval,
    showTimelineSkeletonRange,
  };
}
