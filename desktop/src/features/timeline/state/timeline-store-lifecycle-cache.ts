import { eventItems } from "@/features/timeline/model/timeline-normalize";
import {
  buildTimelineWindow,
  type RoomTimeline,
} from "./timeline-room-state";
import type { TimelineFocusRequest } from "./timeline-store-diff-actions";
import {
  clearRoomIndex,
  setRoomIndex,
  setRoomItemIndex,
} from "./timeline-store-items";

const MAX_CACHED_ROOMS = 6;
const MAX_EVENTS_PER_INACTIVE_ROOM = 2500;

interface TimelineLifecycleCacheState {
  timelines: Record<string, RoomTimeline>;
  roomOrder: string[];
  focusRequests: Record<string, TimelineFocusRequest>;
}

type TimelineLifecycleCacheSet = (
  updater: (
    state: TimelineLifecycleCacheState,
  ) => TimelineLifecycleCacheState | Partial<TimelineLifecycleCacheState>,
) => void;

interface PruneInactiveTimelineCacheOptions {
  setTimelineState: TimelineLifecycleCacheSet;
  clearRoomQueues: (timelineKey: string) => void;
  clearSkeletonRoomTimers: (timelineKey: string) => void;
  cancelPendingTimelineClose: (timelineKey: string) => void;
  unsubscribeTimeline: (timelineKey: string) => void;
}

export function pruneInactiveTimelineCache(options: PruneInactiveTimelineCacheOptions): void {
  options.setTimelineState((state) => {
    const roomOrder = [...state.roomOrder];
    const timelines = { ...state.timelines };
    const focusRequests = { ...state.focusRequests };

    for (const id of roomOrder) {
      const timeline = timelines[id];
      if (!timeline) continue;
      if (timeline.events.length > MAX_EVENTS_PER_INACTIVE_ROOM) {
        let keptEventCount = 0;
        let startIndex = timeline.items.length;
        while (startIndex > 0 && keptEventCount < MAX_EVENTS_PER_INACTIVE_ROOM) {
          startIndex -= 1;
          if (timeline.items[startIndex]?.type === "Event") keptEventCount += 1;
        }
        const items = timeline.items.slice(startIndex);
        const events = eventItems(items);
        timelines[id] = {
          ...timeline,
          items,
          events,
          window: buildTimelineWindow(items, false, timeline.hitEnd),
          hitStart: false,
        };
        setRoomItemIndex(id, items);
        setRoomIndex(id, events);
      }
    }

    while (roomOrder.length > MAX_CACHED_ROOMS) {
      const evict = roomOrder[0];
      if (!evict) break;
      roomOrder.shift();
      delete timelines[evict];
      delete focusRequests[evict];
      clearRoomIndex(evict);
      options.clearRoomQueues(evict);
      options.clearSkeletonRoomTimers(evict);
      options.cancelPendingTimelineClose(evict);
      options.unsubscribeTimeline(evict);
    }

    return { timelines, focusRequests, roomOrder };
  });
}
