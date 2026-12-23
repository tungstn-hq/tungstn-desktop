import type { TimelineItemData } from "@/core/types";
import { createTimelineWindowState } from "./timeline-window-controller";
import { capSideCache, TIMELINE_WINDOW, withDerivedState } from "./timeline-window-model";
import type { RoomTimeline } from "./timeline-room-state";

/** Install only the SDK's contiguous live window; retain its displayed history
 * by remote identity, since SDK item IDs change across subscriptions. */
export function liveHandoverWindow(previous: RoomTimeline, items: TimelineItemData[]) {
  const first = previous.window.activeEvents.find((event) => event.remote_event_id)?.remote_event_id;
  const last = previous.window.activeEvents.findLast((event) => event.remote_event_id)?.remote_event_id;
  const indexOf = (id: string | null | undefined) => items.findIndex((item) => item.type === "Event" && item.event.remote_event_id === id);
  const start = Math.max(0, indexOf(first));
  const end = previous.hitEnd ? items.length : Math.max(start + 1, indexOf(last) + 1);
  return withDerivedState(createTimelineWindowState({ hitStart: false, hitEnd: true }), items.slice(start, end), {
    beforeCache: capSideCache(items.slice(0, start), TIMELINE_WINDOW.sideCacheMaxRows, "newest"),
    afterCache: capSideCache(items.slice(end), TIMELINE_WINDOW.sideCacheMaxRows, "oldest"),
  });
}
